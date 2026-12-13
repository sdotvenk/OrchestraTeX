//! Converts XeTeX's XDV output to PDF for OrchestraTeX's live preview.
//!
//! This is a permissively licensed replacement for the part of xdvipdfmx a preview
//! needs: text in native (OpenType/TrueType) and TFM/Type 1 fonts, rules, colors,
//! transformations, raw PDF graphics from `pdf:` specials (TikZ, pgfplots), named
//! objects and form XObjects, and PNG, JPEG and PDF pictures. Hyperlinks, outlines
//! and document metadata are ignored.
//!
//! [`Converter`] keeps fonts, pictures and the parsed form of every page between
//! calls, so converting a stream that differs from the last one only in a few pages
//! costs little more than writing the file.

pub mod fonts;
mod images;
pub mod kpse;
pub mod pic;
pub mod pobj;
pub mod xdv;

use fonts::{FaceInfo, Tfm, Type1};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use pobj::Pobj;
use std::collections::{hash_map::DefaultHasher, BTreeSet, HashMap};
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::Arc;
use xdv::{FontDef, Glyph, Sink};

/// Kinds of files the converter asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FileKind {
    Tfm,
    Type1,
    Encoding,
    Map,
    OpenType,
    Picture,
}

/// Finds and reads TeX support files and pictures.
pub trait Resolver: Send + Sync {
    /// Read `name` (a bare file name, a path relative to the project, or an absolute
    /// path). Returns the file's path and contents.
    fn read(&self, name: &str, kind: FileKind) -> Option<(PathBuf, Arc<Vec<u8>>)>;
}

/// TeX scaled points to PDF points.
const SP_TO_BP: f64 = 72.0 / 72.27 / 65536.0;
const PT_TO_BP: f64 = 72.0 / 72.27;
const DEFAULT_PAGE: (f64, f64) = (612.0, 792.0);

fn fmt(v: f64) -> String {
    let r = (v * 1000.0).round() / 1000.0;
    if r == r.trunc() {
        format!("{}", r as i64)
    } else {
        let s = format!("{r:.3}");
        s.trim_end_matches('0').to_string()
    }
}

/// How a DVI font draws.
enum DviFont {
    Tfm {
        tfm: Arc<Tfm>,
        size: i32,
        pdf: Option<usize>,
    },
    Native {
        size: i32,
        extend: f64,
        slant: f64,
        embolden: f64,
        rgba: Option<u32>,
        pdf: Option<usize>,
    },
    Missing,
}

enum PdfFontKind {
    Type1 {
        tfm: Arc<Tfm>,
        program: Arc<Type1>,
        encoding: Option<Arc<Vec<String>>>,
        name: String,
        slant: f64,
        extend: f64,
    },
    Native {
        data: Arc<Vec<u8>>,
        index: u32,
        info: Arc<FaceInfo>,
    },
}

/// An embedded font program and each original glyph's CID.
type Subset = (Vec<u8>, HashMap<u16, u16>);

/// A form being collected: name, bounding box, origin and items.
type OpenForm = (String, [f64; 4], (f64, f64), Vec<Item>);
/// A finished form: object id, bounding box, origin, items and extra dictionary.
type Form = (ObjectId, [f64; 4], (f64, f64), Vec<Item>, Option<Pobj>);

struct PdfFont {
    kind: PdfFontKind,
}

impl PdfFont {
    /// Advance of `code` per 1000 units of text space.
    fn advance(&self, code: u16) -> f64 {
        match &self.kind {
            PdfFontKind::Type1 { tfm, .. } => tfm.width(code as u32) * 1000.0,
            PdfFontKind::Native { info, .. } => info.advance(code),
        }
    }
}

#[derive(Clone, Debug)]
enum Item {
    Text {
        font: usize,
        size: f64,
        extend: f64,
        slant: f64,
        embolden: f64,
        rgba: Option<u32>,
        glyphs: Vec<(u16, f64, f64)>,
    },
    Rule {
        x: f64,
        y: f64,
        w: f64,
        h: f64,
    },
    Raw(String),
    Image {
        image: usize,
        matrix: [f64; 6],
    },
    BeginForm {
        name: String,
        bbox: [f64; 4],
        origin: (f64, f64),
    },
    EndForm {
        dict: Option<Pobj>,
    },
    UseForm {
        name: String,
        x: f64,
        y: f64,
    },
    /// `pdf:put @resources` inside a form.
    Resources(Pobj),
}

#[derive(Clone, Debug)]
enum ObjOp {
    Define {
        name: String,
        obj: Pobj,
    },
    Put {
        name: String,
        obj: Pobj,
    },
    Stream {
        name: String,
        data: Vec<u8>,
        dict: Option<Pobj>,
    },
}

/// State carried from one page to the next.
#[derive(Clone, Debug, Default, Hash)]
struct Carry {
    fonts: Vec<(u32, String)>,
    colors: Vec<String>,
    page_size: Option<(u64, u64)>,
}

struct Page {
    size: (f64, f64),
    items: Vec<Item>,
    objs: Vec<ObjOp>,
    resources: Vec<Pobj>,
    font_defs: Vec<(u32, FontDef)>,
    end: Carry,
}

/// Converts XDV streams to PDF documents. See the crate documentation.
pub struct Converter {
    resolver: Box<dyn Resolver>,
    map: Option<HashMap<String, fonts::MapEntry>>,
    dvi_fonts: HashMap<String, Arc<DviFont>>,
    pdf_fonts: Vec<PdfFont>,
    pdf_font_keys: HashMap<String, usize>,
    images: images::Images,
    pages: HashMap<u64, Arc<Page>>,
    subsets: HashMap<(usize, u64), Arc<Subset>>,
    last_complete: Vec<Arc<Page>>,
    warnings: BTreeSet<String>,
}

/// The result of a conversion.
pub struct Output {
    pub pdf: Vec<u8>,
    /// Pages typeset in this stream; later pages come from the last complete run.
    pub fresh_pages: usize,
    pub pages: usize,
}

impl Converter {
    pub fn new(resolver: Box<dyn Resolver>) -> Self {
        Converter {
            resolver,
            map: None,
            dvi_fonts: HashMap::new(),
            pdf_fonts: Vec::new(),
            pdf_font_keys: HashMap::new(),
            images: images::Images::default(),
            pages: HashMap::new(),
            subsets: HashMap::new(),
            last_complete: Vec::new(),
            warnings: BTreeSet::new(),
        }
    }

    /// Problems seen so far (missing fonts or pictures), each reported once.
    pub fn take_warnings(&mut self) -> Vec<String> {
        std::mem::take(&mut self.warnings).into_iter().collect()
    }

    /// Convert the complete pages of `stream`. When `complete` is false (the engine is
    /// still typesetting), pages past the end of the stream are taken from the last
    /// complete conversion so the preview keeps its length while it catches up.
    pub fn convert(&mut self, stream: &[u8], complete: bool) -> Result<Output, String> {
        let mut pages = Vec::new();
        let mut carry = Carry::default();
        let mut table: HashMap<u32, Arc<DviFont>> = HashMap::new();
        for range in xdv::page_ranges(stream) {
            let bytes = &stream[range];
            let mut hasher = DefaultHasher::new();
            bytes.hash(&mut hasher);
            carry.hash(&mut hasher);
            let key = hasher.finish();
            let page = match self.pages.get(&key).cloned() {
                Some(page) => {
                    for (number, def) in &page.font_defs {
                        let font = self.dvi_font(def);
                        table.insert(*number, font);
                    }
                    page
                }
                None => {
                    let page = Arc::new(self.build_page(bytes, &carry, &mut table)?);
                    self.pages.insert(key, page.clone());
                    page
                }
            };
            carry = page.end.clone();
            pages.push(page);
        }
        let fresh_pages = pages.len();
        if complete {
            self.last_complete = pages.clone();
            // Keep the page cache from growing without bound.
            if self.pages.len() > 4 * pages.len() + 64 {
                let keep: Vec<*const Page> = pages.iter().map(Arc::as_ptr).collect();
                self.pages.retain(|_, p| keep.contains(&Arc::as_ptr(p)));
            }
        } else if self.last_complete.len() > pages.len() {
            pages.extend(self.last_complete[pages.len()..].iter().cloned());
        }
        let pdf = self.write(&pages)?;
        Ok(Output {
            pdf,
            fresh_pages,
            pages: pages.len(),
        })
    }

    fn map_entry(&mut self, tfm: &str) -> Option<fonts::MapEntry> {
        if self.map.is_none() {
            let mut map = HashMap::new();
            for name in ["pdftex.map", "dvipdfm.map"] {
                if let Some((_, data)) = self.resolver.read(name, FileKind::Map) {
                    for (k, v) in fonts::parse_map(&String::from_utf8_lossy(&data)) {
                        map.entry(k).or_insert(v);
                    }
                }
            }
            self.map = Some(map);
        }
        self.map.as_ref()?.get(tfm).cloned()
    }

    fn dvi_font(&mut self, def: &FontDef) -> Arc<DviFont> {
        let key = format!("{def:?}");
        if let Some(font) = self.dvi_fonts.get(&key) {
            return font.clone();
        }
        let font = Arc::new(self.load_font(def));
        self.dvi_fonts.insert(key, font.clone());
        font
    }

    fn load_font(&mut self, def: &FontDef) -> DviFont {
        match def {
            FontDef::Tfm { name, size, .. } => {
                let Some(tfm) = self
                    .resolver
                    .read(&format!("{name}.tfm"), FileKind::Tfm)
                    .and_then(|(_, data)| Tfm::parse(&data))
                else {
                    self.warnings
                        .insert(format!("Font metrics for {name} not found"));
                    return DviFont::Missing;
                };
                let tfm = Arc::new(tfm);
                let pdf = self.type1_font(name, &tfm);
                if pdf.is_none() {
                    self.warnings.insert(format!("No Type 1 font for {name}"));
                }
                DviFont::Tfm {
                    tfm,
                    size: *size,
                    pdf,
                }
            }
            FontDef::Native {
                path,
                index,
                size,
                rgba,
                extend,
                slant,
                embolden,
                ..
            } => {
                let key = format!("native:{path}:{index}");
                let pdf = match self.pdf_font_keys.get(&key) {
                    Some(i) => Some(*i),
                    None => {
                        let loaded =
                            self.resolver
                                .read(path, FileKind::OpenType)
                                .and_then(|(_, data)| {
                                    let info = FaceInfo::parse(&data, *index)?;
                                    Some(PdfFontKind::Native {
                                        data,
                                        index: *index,
                                        info: Arc::new(info),
                                    })
                                });
                        match loaded {
                            Some(kind) => {
                                self.pdf_fonts.push(PdfFont { kind });
                                self.pdf_font_keys.insert(key, self.pdf_fonts.len() - 1);
                                Some(self.pdf_fonts.len() - 1)
                            }
                            None => {
                                self.warnings.insert(format!("Font {path} not found"));
                                None
                            }
                        }
                    }
                };
                DviFont::Native {
                    size: *size,
                    extend: *extend,
                    slant: *slant,
                    embolden: *embolden,
                    rgba: *rgba,
                    pdf,
                }
            }
        }
    }

    fn type1_font(&mut self, name: &str, tfm: &Arc<Tfm>) -> Option<usize> {
        let key = format!("tfm:{name}");
        if let Some(i) = self.pdf_font_keys.get(&key) {
            return Some(*i);
        }
        let entry = self.map_entry(name)?;
        let file = entry.font_file.clone()?;
        let (_, data) = self.resolver.read(&file, FileKind::Type1)?;
        let mut program = Type1::parse(&data)?;
        // Compressed once here; embedded as is on every conversion.
        program.data = images::deflate(&program.data);
        let encoding = entry.encoding.as_ref().and_then(|enc| {
            let (_, data) = self.resolver.read(enc, FileKind::Encoding)?;
            Some(Arc::new(fonts::parse_encoding(&String::from_utf8_lossy(
                &data,
            ))))
        });
        let ps_name = program
            .font_name
            .clone()
            .or(entry.ps_name.clone())
            .unwrap_or_else(|| name.to_string());
        self.pdf_fonts.push(PdfFont {
            kind: PdfFontKind::Type1 {
                tfm: tfm.clone(),
                program: Arc::new(program),
                encoding,
                name: ps_name,
                slant: entry.slant,
                extend: entry.extend,
            },
        });
        self.pdf_font_keys.insert(key, self.pdf_fonts.len() - 1);
        Some(self.pdf_fonts.len() - 1)
    }

    fn build_page(
        &mut self,
        bytes: &[u8],
        carry: &Carry,
        table: &mut HashMap<u32, Arc<DviFont>>,
    ) -> Result<Page, String> {
        let mut builder = PageBuilder {
            conv: self,
            table,
            page: Page {
                size: carry
                    .page_size
                    .map(|(w, h)| (f64::from_bits(w), f64::from_bits(h)))
                    .unwrap_or(DEFAULT_PAGE),
                items: Vec::new(),
                objs: Vec::new(),
                resources: Vec::new(),
                font_defs: Vec::new(),
                end: carry.clone(),
            },
            colors: carry.colors.clone(),
            deferred: Vec::new(),
            form_depth: 0,
        };
        xdv::run(bytes, &mut builder).map_err(|e| e.to_string())?;
        builder.finish();
        Ok(builder.page)
    }
}

struct PageBuilder<'a> {
    conv: &'a mut Converter,
    table: &'a mut HashMap<u32, Arc<DviFont>>,
    page: Page,
    colors: Vec<String>,
    /// Items positioned in DVI space, converted once the page size is known.
    deferred: Vec<Deferred>,
    form_depth: usize,
}

/// Page items keep DVI coordinates until the page ends, because the page size can
/// be set by a special anywhere on the page.
enum Deferred {
    Glyphs {
        font: Arc<DviFont>,
        h: i32,
        v: i32,
        glyphs: Vec<Glyph>,
    },
    Char {
        font: Arc<DviFont>,
        code: u32,
        h: i32,
        v: i32,
    },
    Rule {
        h: i32,
        v: i32,
        w: i32,
        ht: i32,
    },
    Raw(String),
    /// Raw content with the current point substituted in.
    AtPoint {
        h: i32,
        v: i32,
        f: fn(f64, f64, &str) -> String,
        arg: String,
    },
    Image {
        image: usize,
        h: i32,
        v: i32,
        matrix: [f64; 6],
    },
    BeginForm {
        name: String,
        h: i32,
        v: i32,
        w: f64,
        ht: f64,
        depth: f64,
    },
    EndForm {
        dict: Option<Pobj>,
    },
    UseForm {
        name: String,
        h: i32,
        v: i32,
    },
    Resources(Pobj),
}

impl PageBuilder<'_> {
    fn finish(&mut self) {
        let (_, height) = self.page.size;
        // Inside a form, positions are relative to the point where it began.
        let mut origins: Vec<(f64, f64)> = Vec::new();
        let page_at = |h: i32, v: i32| {
            (
                72.0 + h as f64 * SP_TO_BP,
                height - 72.0 - v as f64 * SP_TO_BP,
            )
        };
        let mut items: Vec<Item> = Vec::new();
        for d in std::mem::take(&mut self.deferred) {
            let (ox, oy) = origins.last().copied().unwrap_or((0.0, 0.0));
            let at = |h: i32, v: i32| {
                let (x, y) = page_at(h, v);
                (x - ox, y - oy)
            };
            match d {
                Deferred::Glyphs { font, h, v, glyphs } => {
                    if let DviFont::Native {
                        size,
                        extend,
                        slant,
                        embolden,
                        rgba,
                        pdf: Some(pdf),
                    } = *font
                    {
                        let (x, y) = at(h, v);
                        let glyphs = glyphs
                            .iter()
                            .map(|g| (g.id, x + g.dx as f64 * SP_TO_BP, y - g.dy as f64 * SP_TO_BP))
                            .collect();
                        items.push(Item::Text {
                            font: pdf,
                            size: size as f64 * SP_TO_BP,
                            extend,
                            slant,
                            embolden,
                            rgba,
                            glyphs,
                        });
                    }
                }
                Deferred::Char { font, code, h, v } => {
                    if let DviFont::Tfm {
                        size,
                        pdf: Some(pdf),
                        ..
                    } = *font
                    {
                        let (x, y) = at(h, v);
                        let size = size as f64 * SP_TO_BP;
                        let (slant, extend) = match &self.conv.pdf_fonts[pdf].kind {
                            PdfFontKind::Type1 { slant, extend, .. } => (*slant, *extend),
                            _ => (0.0, 1.0),
                        };
                        // Merge with the previous run in the same font and size.
                        if let Some(Item::Text {
                            font,
                            size: s,
                            glyphs,
                            ..
                        }) = items.last_mut()
                        {
                            if *font == pdf && *s == size {
                                glyphs.push((code as u16, x, y));
                                continue;
                            }
                        }
                        items.push(Item::Text {
                            font: pdf,
                            size,
                            extend,
                            slant,
                            embolden: 0.0,
                            rgba: None,
                            glyphs: vec![(code as u16, x, y)],
                        });
                    }
                }
                Deferred::Rule { h, v, w, ht } => {
                    let (x, y) = at(h, v);
                    items.push(Item::Rule {
                        x,
                        y,
                        w: w as f64 * SP_TO_BP,
                        h: ht as f64 * SP_TO_BP,
                    });
                }
                Deferred::Raw(s) => items.push(Item::Raw(s)),
                Deferred::AtPoint { h, v, f, arg } => {
                    let (x, y) = at(h, v);
                    items.push(Item::Raw(f(x, y, &arg)));
                }
                Deferred::Image {
                    image,
                    h,
                    v,
                    matrix,
                } => {
                    let (x, y) = at(h, v);
                    let [a, b, c, d, e, f] = matrix;
                    items.push(Item::Image {
                        image,
                        matrix: [a, b, c, d, e + x, f + y],
                    });
                }
                Deferred::BeginForm {
                    name,
                    h,
                    v,
                    w,
                    ht,
                    depth,
                } => {
                    origins.push(page_at(h, v));
                    items.push(Item::BeginForm {
                        name,
                        bbox: [0.0, -depth, w, ht],
                        origin: (0.0, 0.0),
                    });
                }
                Deferred::EndForm { dict } => {
                    origins.pop();
                    items.push(Item::EndForm { dict });
                }
                Deferred::Resources(r) => items.push(Item::Resources(r)),
                Deferred::UseForm { name, h, v } => {
                    let (x, y) = at(h, v);
                    items.push(Item::UseForm { name, x, y });
                }
            }
        }
        self.page.items = items;
        self.page.end.colors = self.colors.clone();
    }

    fn set_color(&mut self, ops: String) {
        self.deferred.push(Deferred::Raw(ops));
    }

    fn special_text(&mut self, h: i32, v: i32, text: &str) {
        let text = text.trim_start();
        if let Some(rest) = text.strip_prefix("color") {
            let rest = rest.trim();
            if rest == "pop" {
                self.colors.pop();
                let ops = self
                    .colors
                    .last()
                    .cloned()
                    .unwrap_or_else(|| "0 g 0 G".into());
                self.set_color(ops);
            } else if let Some(spec) = rest.strip_prefix("push") {
                if let Some(ops) = color_ops(spec) {
                    self.colors.push(ops.clone());
                    self.set_color(ops);
                }
            } else if let Some(ops) = color_ops(rest) {
                if let Some(top) = self.colors.last_mut() {
                    *top = ops.clone();
                } else {
                    self.colors.push(ops.clone());
                }
                self.set_color(ops);
            }
            return;
        }
        if let Some(size) = text.strip_prefix("papersize=") {
            let mut parts = size.split(',');
            if let (Some(w), Some(hh)) = (
                parts.next().and_then(dimension),
                parts.next().and_then(dimension),
            ) {
                self.set_page_size(w, hh);
            }
            return;
        }
        if let Some(rest) = text.strip_prefix("x:") {
            self.x_special(h, v, rest);
            return;
        }
        let Some(rest) = text.strip_prefix("pdf:") else {
            return;
        };
        let rest = rest.trim_start();
        let (command, args) = rest
            .find(|c: char| c.is_whitespace() || c == '<' || c == '[' || c == '(' || c == '@')
            .map(|i| (&rest[..i], &rest[i..]))
            .unwrap_or((rest, ""));
        let args = args.trim_start();
        match command {
            "pagesize" => {
                let mut p = pobj::Parser::new(args.as_bytes());
                let (mut w, mut ht) = (None, None);
                while let Some(word) = p.word() {
                    match word {
                        "width" => w = p.word().and_then(dimension),
                        "height" => ht = p.word().and_then(dimension),
                        _ => {}
                    }
                }
                if let (Some(w), Some(ht)) = (w, ht) {
                    self.set_page_size(w, ht);
                }
            }
            "literal" | "code" | "content" => {
                let (direct, ops) = match args.split_once(char::is_whitespace) {
                    Some(("direct", ops)) | Some(("page", ops)) => (true, ops),
                    _ if args == "direct" || args == "page" => (true, ""),
                    _ => (command == "code", args),
                };
                if direct {
                    self.deferred.push(Deferred::Raw(ops.to_string()));
                } else if command == "content" {
                    self.deferred.push(Deferred::AtPoint {
                        h,
                        v,
                        f: |x, y, ops| format!("q 1 0 0 1 {} {} cm {ops} Q", fmt(x), fmt(y)),
                        arg: ops.to_string(),
                    });
                } else {
                    self.deferred.push(Deferred::AtPoint {
                        h,
                        v,
                        f: |x, y, ops| {
                            format!(
                                "1 0 0 1 {} {} cm {ops} 1 0 0 1 {} {} cm",
                                fmt(x),
                                fmt(y),
                                fmt(-x),
                                fmt(-y)
                            )
                        },
                        arg: ops.to_string(),
                    });
                }
            }
            "bcontent" => self.deferred.push(Deferred::AtPoint {
                h,
                v,
                f: |x, y, _| format!("q 1 0 0 1 {} {} cm", fmt(x), fmt(y)),
                arg: String::new(),
            }),
            "econtent" | "etrans" => self.deferred.push(Deferred::Raw("Q".into())),
            "btrans" => {
                let m = transform(args).unwrap_or([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
                self.deferred.push(Deferred::AtPoint {
                    h,
                    v,
                    f: |x, y, m| format!("q {}", around(x, y, m)),
                    arg: matrix_string(m),
                });
            }
            "bcolor" | "bc" => {
                let mut p = pobj::Parser::new(args.as_bytes());
                let fill = p.object();
                let stroke = p.object();
                let ops = match (
                    fill.as_ref().and_then(array_color),
                    stroke.as_ref().and_then(array_color),
                ) {
                    (Some((f, _)), Some((_, s))) => Some(format!("{f} {s}")),
                    (Some((f, s)), None) => Some(format!("{f} {s}")),
                    _ => None,
                };
                if let Some(ops) = ops {
                    self.colors.push(ops.clone());
                    self.set_color(ops);
                }
            }
            "ecolor" | "ec" => {
                self.colors.pop();
                let ops = self
                    .colors
                    .last()
                    .cloned()
                    .unwrap_or_else(|| "0 g 0 G".into());
                self.set_color(ops);
            }
            "image" => self.image(h, v, args),
            "obj" | "put" | "stream" | "fstream" => self.object_special(command, args),
            "bxobj" | "beginxobj" => {
                let mut p = pobj::Parser::new(args.as_bytes());
                let Some(Pobj::Named(name)) = p.object() else {
                    return;
                };
                let (mut w, mut ht, mut depth) = (0.0, 0.0, 0.0);
                while let Some(word) = p.word() {
                    match word {
                        "width" => w = p.word().and_then(dimension).unwrap_or(0.0),
                        "height" => ht = p.word().and_then(dimension).unwrap_or(0.0),
                        "depth" => depth = p.word().and_then(dimension).unwrap_or(0.0),
                        "bbox" => {
                            let n: Vec<f64> = (0..4).filter_map(|_| p.number()).collect();
                            if n.len() == 4 {
                                w = n[2] - n[0];
                                ht = n[3];
                                depth = -n[1];
                            }
                        }
                        _ => {}
                    }
                }
                self.form_depth += 1;
                self.deferred.push(Deferred::BeginForm {
                    name,
                    h,
                    v,
                    w,
                    ht,
                    depth,
                });
            }
            "exobj" | "endxobj" => {
                let dict = pobj::parse(args.as_bytes());
                self.form_depth = self.form_depth.saturating_sub(1);
                self.deferred.push(Deferred::EndForm { dict });
            }
            "uxobj" | "usexobj" => {
                if let Some(Pobj::Named(name)) = pobj::parse(args.as_bytes()) {
                    self.deferred.push(Deferred::UseForm { name, h, v });
                }
            }
            _ => {}
        }
    }

    fn x_special(&mut self, h: i32, v: i32, rest: &str) {
        let mut words = rest.split_whitespace();
        match words.next() {
            Some("gsave") => self.deferred.push(Deferred::Raw("q".into())),
            Some("grestore") => self.deferred.push(Deferred::Raw("Q".into())),
            Some("scale") => {
                let sx: f64 = words.next().and_then(|w| w.parse().ok()).unwrap_or(1.0);
                let sy: f64 = words.next().and_then(|w| w.parse().ok()).unwrap_or(sx);
                self.deferred.push(Deferred::AtPoint {
                    h,
                    v,
                    f: |x, y, m| around(x, y, m),
                    arg: matrix_string([sx, 0.0, 0.0, sy, 0.0, 0.0]),
                });
            }
            Some("rotate") => {
                let deg: f64 = words.next().and_then(|w| w.parse().ok()).unwrap_or(0.0);
                let (s, c) = deg.to_radians().sin_cos();
                self.deferred.push(Deferred::AtPoint {
                    h,
                    v,
                    f: |x, y, m| around(x, y, m),
                    arg: matrix_string([c, s, -s, c, 0.0, 0.0]),
                });
            }
            _ => {}
        }
    }

    fn set_page_size(&mut self, w: f64, h: f64) {
        self.page.size = (w, h);
        self.page.end.page_size = Some((w.to_bits(), h.to_bits()));
    }

    fn object_special(&mut self, command: &str, args: &str) {
        let mut p = pobj::Parser::new(args.as_bytes());
        let Some(Pobj::Named(name)) = p.object() else {
            return;
        };
        match command {
            "obj" => {
                if let Some(obj) = p.object() {
                    self.page.objs.push(ObjOp::Define { name, obj });
                }
            }
            "put" => {
                if let Some(obj) = p.object() {
                    if name == "resources" && self.form_depth > 0 {
                        self.deferred.push(Deferred::Resources(obj));
                    } else if name == "resources" {
                        self.page.resources.push(obj);
                    } else {
                        self.page.objs.push(ObjOp::Put { name, obj });
                    }
                }
            }
            _ => {
                if let Some(Pobj::Str(data)) = p.object() {
                    let dict = p.object();
                    let data = if command == "fstream" {
                        let file = String::from_utf8_lossy(&data).into_owned();
                        match self.conv.resolver.read(&file, FileKind::Picture) {
                            Some((_, d)) => d.to_vec(),
                            None => return,
                        }
                    } else {
                        data
                    };
                    self.page.objs.push(ObjOp::Stream { name, data, dict });
                }
            }
        }
    }

    fn image(&mut self, h: i32, v: i32, args: &str) {
        let mut p = pobj::Parser::new(args.as_bytes());
        if p.peek() == Some(b'@') {
            // A named image for later use; not supported.
            return;
        }
        let mut matrix = None;
        let (mut width, mut height, mut scale, mut xscale, mut yscale, mut rotate) =
            (None, None, None, None, None, 0.0);
        let mut page = 1;
        let mut pagebox = None;
        let mut file = None;
        while let Some(b) = p.peek() {
            if b == b'(' {
                if let Some(Pobj::Str(s)) = p.object() {
                    file = Some(String::from_utf8_lossy(&s).into_owned());
                }
                break;
            }
            let Some(word) = p.word() else { break };
            match word {
                "matrix" => {
                    let n: Vec<f64> = (0..6).filter_map(|_| p.number()).collect();
                    if n.len() == 6 {
                        matrix = Some([n[0], n[1], n[2], n[3], n[4] * PT_TO_BP, n[5] * PT_TO_BP]);
                    }
                }
                "width" => width = p.word().and_then(dimension),
                "height" => height = p.word().and_then(dimension),
                "depth" => {
                    p.word();
                }
                "scale" => scale = p.number(),
                "xscale" => xscale = p.number(),
                "yscale" => yscale = p.number(),
                "rotate" => rotate = p.number().unwrap_or(0.0),
                "page" => page = p.number().unwrap_or(1.0) as i32,
                "pagebox" => pagebox = p.word().map(str::to_string),
                "bbox" => {
                    (0..4).for_each(|_| {
                        p.number();
                    });
                }
                "clip" | "hide" => {
                    p.number();
                }
                _ => {}
            }
        }
        let Some(file) = file else { return };
        let Some((image, natural)) =
            self.conv
                .images
                .load(&*self.conv.resolver, &file, page.max(1), pagebox.as_deref())
        else {
            self.conv
                .warnings
                .insert(format!("Picture {file} not found or not supported"));
            return;
        };
        // The image object draws in its natural size with its lower-left corner at
        // the origin; `place` positions it relative to the current point.
        let (nw, nh) = natural;
        let place = match matrix {
            Some(m) => m,
            None => {
                let (mut sx, mut sy) = match (width, height) {
                    (Some(w), Some(hh)) => (w / nw, hh / nh),
                    (Some(w), None) => (w / nw, w / nw),
                    (None, Some(hh)) => (hh / nh, hh / nh),
                    (None, None) => (1.0, 1.0),
                };
                if let Some(s) = scale {
                    sx *= s;
                    sy *= s;
                }
                sx *= xscale.unwrap_or(1.0);
                sy *= yscale.unwrap_or(1.0);
                let (s, c) = rotate.to_radians().sin_cos();
                [sx * c, sx * s, -sy * s, sy * c, 0.0, 0.0]
            }
        };
        self.deferred.push(Deferred::Image {
            image,
            h,
            v,
            matrix: place,
        });
    }
}

impl Sink for PageBuilder<'_> {
    fn begin_page(&mut self, _counts: [i32; 10]) {
        // Re-establish the color in effect where the last page ended.
        if let Some(ops) = self.colors.last().cloned() {
            self.deferred.push(Deferred::Raw(ops));
        }
    }

    fn end_page(&mut self) {}

    fn define_font(&mut self, number: u32, def: FontDef) {
        let font = self.conv.dvi_font(&def);
        self.table.insert(number, font);
        self.page.end.fonts.push((number, format!("{def:?}")));
        self.page.font_defs.push((number, def));
    }

    fn char(&mut self, font: u32, code: u32, h: i32, v: i32) -> i32 {
        let Some(f) = self.table.get(&font).cloned() else {
            return 0;
        };
        let width = match &*f {
            DviFont::Tfm { tfm, size, .. } => tfm.width_sp(code, *size),
            _ => 0,
        };
        self.deferred.push(Deferred::Char {
            font: f,
            code,
            h,
            v,
        });
        width
    }

    fn glyphs(&mut self, font: u32, h: i32, v: i32, glyphs: &[Glyph]) {
        if let Some(f) = self.table.get(&font).cloned() {
            self.deferred.push(Deferred::Glyphs {
                font: f,
                h,
                v,
                glyphs: glyphs.to_vec(),
            });
        }
    }

    fn rule(&mut self, h: i32, v: i32, width: i32, height: i32) {
        self.deferred.push(Deferred::Rule {
            h,
            v,
            w: width,
            ht: height,
        });
    }

    fn special(&mut self, h: i32, v: i32, text: &[u8]) {
        let text = String::from_utf8_lossy(text);
        self.special_text(h, v, &text);
    }
}

/// Parse a TeX dimension like `614.295pt`, `8.5in` or `210mm` into PDF points.
fn dimension(s: &str) -> Option<f64> {
    let s = s.trim();
    let split = s.find(|c: char| c.is_ascii_alphabetic()).unwrap_or(s.len());
    let (num, unit) = s.split_at(split);
    let value: f64 = num.trim().parse().ok()?;
    let unit = unit.trim_start_matches("true");
    let factor = match unit {
        "pt" => PT_TO_BP,
        "bp" | "" => 1.0,
        "in" => 72.0,
        "cm" => 72.0 / 2.54,
        "mm" => 72.0 / 25.4,
        "pc" => 12.0 * PT_TO_BP,
        "dd" => 1238.0 / 1157.0 * PT_TO_BP,
        "cc" => 12.0 * 1238.0 / 1157.0 * PT_TO_BP,
        "sp" => SP_TO_BP,
        _ => return None,
    };
    Some(value * factor)
}

/// Fill and stroke operators for a `color` special's color spec.
fn color_ops(spec: &str) -> Option<String> {
    let words: Vec<&str> = spec.split_whitespace().collect();
    let nums = |n: usize| -> Option<Vec<String>> {
        let v: Vec<String> = words
            .get(1..1 + n)?
            .iter()
            .map(|w| w.parse::<f64>().ok().map(fmt))
            .collect::<Option<_>>()?;
        Some(v)
    };
    match *words.first()? {
        "rgb" => {
            let v = nums(3)?.join(" ");
            Some(format!("{v} rg {v} RG"))
        }
        "cmyk" => {
            let v = nums(4)?.join(" ");
            Some(format!("{v} k {v} K"))
        }
        "gray" | "grey" => {
            let v = nums(1)?.join(" ");
            Some(format!("{v} g {v} G"))
        }
        "Black" | "black" => Some("0 g 0 G".into()),
        "White" | "white" => Some("1 g 1 G".into()),
        _ => None,
    }
}

/// Fill and stroke operators for a `pdf:bcolor` array.
fn array_color(obj: &Pobj) -> Option<(String, String)> {
    let Pobj::Array(items) = obj else { return None };
    let v: Vec<String> = items
        .iter()
        .map(|i| match i {
            Pobj::Int(n) => Some(fmt(*n as f64)),
            Pobj::Real(r) => Some(fmt(*r)),
            _ => None,
        })
        .collect::<Option<_>>()?;
    let s = v.join(" ");
    match v.len() {
        1 => Some((format!("{s} g"), format!("{s} G"))),
        3 => Some((format!("{s} rg"), format!("{s} RG"))),
        4 => Some((format!("{s} k"), format!("{s} K"))),
        _ => None,
    }
}

/// Parse a transformation for `pdf:btrans`.
fn transform(args: &str) -> Option<[f64; 6]> {
    let mut p = pobj::Parser::new(args.as_bytes());
    let mut m = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    let (mut sx, mut sy, mut rot) = (1.0, 1.0, 0.0);
    let mut have_matrix = false;
    while let Some(word) = p.word() {
        match word {
            "matrix" => {
                let n: Vec<f64> = (0..6).filter_map(|_| p.number()).collect();
                if n.len() == 6 {
                    m = [n[0], n[1], n[2], n[3], n[4] * PT_TO_BP, n[5] * PT_TO_BP];
                    have_matrix = true;
                }
            }
            "scale" => {
                let s = p.number()?;
                sx = s;
                sy = s;
            }
            "xscale" => sx = p.number()?,
            "yscale" => sy = p.number()?,
            "rotate" => rot = p.number()?,
            _ => {}
        }
    }
    if have_matrix {
        return Some(m);
    }
    let (s, c) = rot.to_radians().sin_cos();
    Some([sx * c, sx * s, -sy * s, sy * c, 0.0, 0.0])
}

fn matrix_string(m: [f64; 6]) -> String {
    m.iter().map(|v| fmt(*v)).collect::<Vec<_>>().join(" ")
}

/// `cm` operators applying matrix `m` around the point (x, y).
fn around(x: f64, y: f64, m: &str) -> String {
    format!(
        "1 0 0 1 {} {} cm {m} cm 1 0 0 1 {} {} cm",
        fmt(x),
        fmt(y),
        fmt(-x),
        fmt(-y)
    )
}

fn hex_code(out: &mut String, code: u16, two_bytes: bool) {
    use std::fmt::Write;
    if two_bytes {
        let _ = write!(out, "{code:04X}");
    } else {
        let _ = write!(out, "{:02X}", code as u8);
    }
}

fn name_key(s: &str) -> Vec<u8> {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() { b } else { b'_' })
        .collect()
}

impl Converter {
    fn write(&mut self, pages: &[Arc<Page>]) -> Result<Vec<u8>, String> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let resources_id = doc.new_object_id();

        // Glyphs used per font, for subsetting.
        let mut used: HashMap<usize, BTreeSet<u16>> = HashMap::new();
        for page in pages {
            for item in &page.items {
                if let Item::Text { font, glyphs, .. } = item {
                    used.entry(*font)
                        .or_default()
                        .extend(glyphs.iter().map(|g| g.0));
                }
            }
        }
        let mut font_dict = Dictionary::new();
        let mut cid_maps: HashMap<usize, Arc<Subset>> = HashMap::new();
        let mut font_ids: Vec<usize> = used.keys().copied().collect();
        font_ids.sort_unstable();
        for font in font_ids {
            let glyphs = &used[&font];
            match self.write_font(&mut doc, font, glyphs) {
                Some((id, subset)) => {
                    font_dict.set(format!("F{font}"), Object::Reference(id));
                    if let Some(subset) = subset {
                        cid_maps.insert(font, subset);
                    }
                }
                None => {
                    self.warnings.insert("A font could not be embedded".into());
                }
            }
        }

        // Named objects, in document order.
        let mut names: HashMap<String, ObjectId> = HashMap::new();
        let mut bodies: HashMap<String, Pobj> = HashMap::new();
        let mut streams: HashMap<String, (Vec<u8>, Option<Pobj>)> = HashMap::new();
        for page in pages {
            for op in &page.objs {
                match op {
                    ObjOp::Define { name, obj } => {
                        names
                            .entry(name.clone())
                            .or_insert_with(|| doc.new_object_id());
                        bodies.insert(name.clone(), obj.clone());
                    }
                    ObjOp::Put { name, obj } => {
                        names
                            .entry(name.clone())
                            .or_insert_with(|| doc.new_object_id());
                        let body = bodies.entry(name.clone()).or_insert_with(|| match obj {
                            Pobj::Array(_) => Pobj::Array(Vec::new()),
                            _ => Pobj::Dict(Vec::new()),
                        });
                        match (body, obj) {
                            (Pobj::Dict(entries), Pobj::Dict(more)) => {
                                for (k, v) in more {
                                    entries.retain(|(key, _)| key != k);
                                    entries.push((k.clone(), v.clone()));
                                }
                            }
                            (Pobj::Array(items), Pobj::Array(more)) => {
                                items.extend(more.iter().cloned())
                            }
                            _ => {}
                        }
                    }
                    ObjOp::Stream { name, data, dict } => {
                        names
                            .entry(name.clone())
                            .or_insert_with(|| doc.new_object_id());
                        streams.insert(name.clone(), (data.clone(), dict.clone()));
                    }
                }
            }
        }

        // Forms (pdf:bxobj ... pdf:exobj).
        let mut xobjects = Dictionary::new();
        let mut forms: Vec<Form> = Vec::new();
        let mut page_items: Vec<Vec<Item>> = Vec::new();
        for page in pages {
            let mut top = Vec::new();
            let mut stack: Vec<OpenForm> = Vec::new();
            for item in &page.items {
                match item {
                    Item::BeginForm { name, bbox, origin } => {
                        stack.push((name.clone(), *bbox, *origin, Vec::new()))
                    }
                    Item::EndForm { dict } => {
                        if let Some((name, bbox, origin, items)) = stack.pop() {
                            let id = *names
                                .entry(name.clone())
                                .or_insert_with(|| doc.new_object_id());
                            forms.push((id, bbox, origin, items, dict.clone()));
                            xobjects.set(name_key(&name), Object::Reference(id));
                        }
                    }
                    other => match stack.last_mut() {
                        Some((_, _, _, items)) => items.push(other.clone()),
                        None => top.push(other.clone()),
                    },
                }
            }
            page_items.push(top);
        }

        // Pictures.
        let mut image_ids: HashMap<usize, ObjectId> = HashMap::new();
        for items in page_items.iter().chain(forms.iter().map(|f| &f.3)) {
            for item in items {
                if let Item::Image { image, .. } = item {
                    if let std::collections::hash_map::Entry::Vacant(e) = image_ids.entry(*image) {
                        if let Some(id) = self.images.write(*image, &mut doc, resources_id) {
                            e.insert(id);
                            xobjects.set(format!("Im{image}"), Object::Reference(id));
                        }
                    }
                }
            }
        }

        for (name, body) in &bodies {
            let id = names[name];
            doc.objects.insert(id, pobj::to_lopdf(body, &names));
        }
        for (name, (data, dict)) in &streams {
            let id = names[name];
            let dict = dict
                .as_ref()
                .and_then(|d| pobj::to_lopdf(d, &names).as_dict().ok().cloned())
                .unwrap_or_default();
            doc.objects
                .insert(id, Object::Stream(Stream::new(dict, data.clone())));
        }
        // Shared resources: fonts, XObjects, and everything pages put in @resources.
        let mut resources = dictionary! {
            "Font" => font_dict,
            "ProcSet" => vec![Object::Name(b"PDF".to_vec()), Object::Name(b"Text".to_vec()), Object::Name(b"ImageB".to_vec()), Object::Name(b"ImageC".to_vec())],
        };
        let mut extra: HashMap<Vec<u8>, Dictionary> = HashMap::new();
        for page in pages {
            for put in &page.resources {
                if let Object::Dictionary(d) = pobj::to_lopdf(put, &names) {
                    for (k, v) in d.iter() {
                        let entry = extra.entry(k.clone()).or_default();
                        match v {
                            Object::Dictionary(inner) => {
                                for (ik, iv) in inner.iter() {
                                    entry.set(ik.clone(), iv.clone());
                                }
                            }
                            Object::Reference(r) => {
                                // A named dictionary that later puts may extend.
                                entry.set(b"__ref".to_vec(), Object::Reference(*r));
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        for (k, d) in extra {
            if k == b"Font" {
                continue;
            }
            let value = match d.get(b"__ref") {
                Ok(Object::Reference(r)) if d.len() == 1 => Object::Reference(*r),
                Ok(Object::Reference(r)) => {
                    // Merge the referenced dictionary's entries in.
                    let mut merged = doc.get_dictionary(*r).cloned().unwrap_or_default();
                    for (ik, iv) in d.iter().filter(|(ik, _)| ik.as_slice() != b"__ref") {
                        merged.set(ik.clone(), iv.clone());
                    }
                    Object::Dictionary(merged)
                }
                _ => Object::Dictionary(d),
            };
            if k == b"XObject" {
                if let Object::Dictionary(d) = &value {
                    for (ik, iv) in d.iter() {
                        xobjects.set(ik.clone(), iv.clone());
                    }
                } else if let Ok(d) = value.as_reference().and_then(|r| doc.get_dictionary(r)) {
                    for (ik, iv) in d.clone().iter() {
                        xobjects.set(ik.clone(), iv.clone());
                    }
                }
                continue;
            }
            resources.set(k, value);
        }
        resources.set("XObject", xobjects);
        doc.objects
            .insert(resources_id, Object::Dictionary(resources));

        for (id, bbox, origin, items, dict) in &forms {
            let content = self.content(items, &cid_maps, image_ids.keys().copied().collect(), None);
            let _ = origin;
            let mut d = dict
                .as_ref()
                .and_then(|d| pobj::to_lopdf(d, &names).as_dict().ok().cloned())
                .unwrap_or_default();
            d.set("Type", Object::Name(b"XObject".to_vec()));
            d.set("Subtype", Object::Name(b"Form".to_vec()));
            d.set(
                "BBox",
                Object::Array(bbox.iter().map(|v| Object::Real(*v)).collect()),
            );
            // A form's own resources (pdf:put @resources inside it) on top of the
            // shared ones.
            let own: Vec<&Pobj> = items
                .iter()
                .filter_map(|i| match i {
                    Item::Resources(r) => Some(r),
                    _ => None,
                })
                .collect();
            if own.is_empty() {
                d.set("Resources", Object::Reference(resources_id));
            } else {
                let mut merged = doc
                    .get_dictionary(resources_id)
                    .cloned()
                    .unwrap_or_default();
                for put in own {
                    if let Object::Dictionary(put) = pobj::to_lopdf(put, &names) {
                        for (k, v) in put.iter() {
                            match (merged.get_mut(k), v) {
                                (Ok(Object::Dictionary(existing)), Object::Dictionary(more)) => {
                                    for (ik, iv) in more.iter() {
                                        existing.set(ik.clone(), iv.clone());
                                    }
                                }
                                _ => merged.set(k.clone(), v.clone()),
                            }
                        }
                    }
                }
                d.set("Resources", merged);
            }
            doc.objects
                .insert(*id, Object::Stream(Stream::new(d, content.into_bytes())));
        }

        let image_set: Vec<usize> = image_ids.keys().copied().collect();
        let mut kids = Vec::new();
        for (page, items) in pages.iter().zip(&page_items) {
            let content = self.content(items, &cid_maps, image_set.clone(), None);
            let content_id = doc.add_object(Stream::new(Dictionary::new(), content.into_bytes()));
            let (w, h) = page.size;
            let page_id = doc.add_object(dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), Object::Real(w), Object::Real(h)],
                "Resources" => resources_id,
                "Contents" => content_id,
            });
            kids.push(Object::Reference(page_id));
        }
        let count = kids.len() as i64;
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => count }),
        );
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        let mut out = Vec::new();
        doc.save_to(&mut out).map_err(|e| e.to_string())?;
        Ok(out)
    }

    fn content(
        &self,
        items: &[Item],
        cid_maps: &HashMap<usize, Arc<Subset>>,
        images: Vec<usize>,
        origin: Option<(f64, f64)>,
    ) -> String {
        use std::fmt::Write;
        let mut out = String::with_capacity(items.len() * 48);
        if let Some((x, y)) = origin {
            let _ = writeln!(out, "1 0 0 1 {} {} cm", fmt(-x), fmt(-y));
        }
        for item in items {
            match item {
                Item::Text {
                    font,
                    size,
                    extend,
                    slant,
                    embolden,
                    rgba,
                    glyphs,
                } => {
                    let Some(pdf) = self.pdf_fonts.get(*font) else {
                        continue;
                    };
                    let cid = cid_maps.get(font);
                    if matches!(pdf.kind, PdfFontKind::Native { .. }) && cid.is_none() {
                        continue;
                    }
                    let two_bytes = cid.is_some();
                    if rgba.is_some() || *embolden != 0.0 {
                        out.push_str("q ");
                        if let Some(c) = rgba {
                            let _ = write!(
                                out,
                                "{} {} {} rg ",
                                fmt((c >> 24) as f64 / 255.0),
                                fmt(((c >> 16) & 255) as f64 / 255.0),
                                fmt(((c >> 8) & 255) as f64 / 255.0)
                            );
                        }
                        if *embolden != 0.0 {
                            let _ = write!(out, "2 Tr {} w ", fmt(embolden * size / 1000.0 * 2.0));
                        }
                    }
                    let _ = write!(out, "BT /F{font} {} Tf ", fmt(*size));
                    let scale = size * extend / 1000.0;
                    let mut run_open = false;
                    let mut next: Option<(f64, f64)> = None;
                    for &(original, x, y) in glyphs {
                        let code = match cid {
                            Some(map) => *map.1.get(&original).unwrap_or(&0),
                            None => original,
                        };
                        let same_line = next.is_some_and(|(_, ny)| (ny - y).abs() < 0.001);
                        if !same_line {
                            if run_open {
                                out.push_str(">] TJ ");
                            }
                            let _ = write!(
                                out,
                                "{} 0 {} 1 {} {} Tm [<",
                                fmt(*extend),
                                fmt(*slant),
                                fmt(x),
                                fmt(y)
                            );
                            run_open = true;
                        } else if let Some((nx, _)) = next {
                            let adjust = (nx - x) / scale;
                            if adjust.abs() >= 0.5 {
                                let _ = write!(out, "> {} <", fmt(adjust.round()));
                            }
                        }
                        hex_code(&mut out, code, two_bytes);
                        let advance = pdf.advance(original);
                        next = Some((x + advance * scale, y));
                    }
                    if run_open {
                        out.push_str(">] TJ ");
                    }
                    out.push_str("ET");
                    if rgba.is_some() || *embolden != 0.0 {
                        out.push_str(" Q");
                    }
                    out.push('\n');
                }
                Item::Rule { x, y, w, h } => {
                    let _ = writeln!(out, "{} {} {} {} re f", fmt(*x), fmt(*y), fmt(*w), fmt(*h));
                }
                Item::Raw(s) => {
                    out.push_str(s);
                    out.push('\n');
                }
                Item::Image { image, matrix } => {
                    if images.contains(image) {
                        let _ = writeln!(out, "q {} cm /Im{image} Do Q", matrix_string(*matrix));
                    }
                }
                Item::UseForm { name, x, y } => {
                    let _ = writeln!(
                        out,
                        "q 1 0 0 1 {} {} cm /{} Do Q",
                        fmt(*x),
                        fmt(*y),
                        String::from_utf8_lossy(&name_key(name))
                    );
                }
                Item::BeginForm { .. } | Item::EndForm { .. } | Item::Resources(_) => {}
            }
        }
        out
    }

    /// Write font `index` with the glyphs in `used`. Returns the font dictionary's id
    /// and, for CID fonts, the subset and glyph-to-CID map.
    fn write_font(
        &mut self,
        doc: &mut Document,
        index: usize,
        used: &BTreeSet<u16>,
    ) -> Option<(ObjectId, Option<Arc<Subset>>)> {
        let real = |v: f64| Object::Real(v);
        match &self.pdf_fonts[index].kind {
            PdfFontKind::Type1 {
                tfm,
                program,
                encoding,
                name,
                ..
            } => {
                let file = doc.add_object(
                    Stream::new(
                        dictionary! {
                            "Length1" => program.lengths[0] as i64,
                            "Length2" => program.lengths[1] as i64,
                            "Length3" => program.lengths[2] as i64,
                            "Filter" => "FlateDecode",
                        },
                        program.data.clone(),
                    )
                    .with_compression(false),
                );
                let b = program.bbox;
                let descriptor = doc.add_object(dictionary! {
                    "Type" => "FontDescriptor",
                    "FontName" => Object::Name(name.as_bytes().to_vec()),
                    "Flags" => 4,
                    "FontBBox" => vec![real(b[0]), real(b[1]), real(b[2]), real(b[3])],
                    "ItalicAngle" => real(program.italic_angle),
                    "Ascent" => real(b[3]),
                    "Descent" => real(b[1]),
                    "CapHeight" => real(b[3]),
                    "StemV" => 80,
                    "FontFile" => file,
                });
                let widths: Vec<Object> = (tfm.first..=tfm.last)
                    .map(|c| real((tfm.width(c) * 1000.0).round()))
                    .collect();
                let mut font = dictionary! {
                    "Type" => "Font",
                    "Subtype" => "Type1",
                    "BaseFont" => Object::Name(name.as_bytes().to_vec()),
                    "FirstChar" => tfm.first as i64,
                    "LastChar" => tfm.last as i64,
                    "Widths" => widths,
                    "FontDescriptor" => descriptor,
                };
                if let Some(enc) = encoding {
                    let mut diffs = vec![Object::Integer(0)];
                    diffs.extend(enc.iter().map(|n| Object::Name(n.as_bytes().to_vec())));
                    font.set(
                        "Encoding",
                        dictionary! { "Type" => "Encoding", "Differences" => diffs },
                    );
                }
                Some((doc.add_object(font), None))
            }
            PdfFontKind::Native {
                data,
                index: face,
                info,
            } => {
                let glyphs: Vec<u16> = used.iter().copied().collect();
                let mut hasher = DefaultHasher::new();
                glyphs.hash(&mut hasher);
                let key = (index, hasher.finish());
                let subset = match self.subsets.get(&key) {
                    Some(s) => s.clone(),
                    None => {
                        let (program, map) = fonts::subset_face(data, *face, info.is_cff, &glyphs)?;
                        let mut enc = flate2::write::ZlibEncoder::new(
                            Vec::new(),
                            flate2::Compression::fast(),
                        );
                        std::io::Write::write_all(&mut enc, &program).ok()?;
                        let s = Arc::new((enc.finish().ok()?, map));
                        self.subsets.insert(key, s.clone());
                        s
                    }
                };
                let tag: String = {
                    let mut h = key.1;
                    (0..6)
                        .map(|_| {
                            let c = (b'A' + (h % 26) as u8) as char;
                            h /= 26;
                            c
                        })
                        .collect()
                };
                let base = format!("{tag}+{}", info.ps_name);
                let mut file_dict = dictionary! { "Filter" => "FlateDecode" };
                if info.is_cff {
                    file_dict.set("Subtype", Object::Name(b"CIDFontType0C".to_vec()));
                }
                let file = doc
                    .add_object(Stream::new(file_dict, subset.0.clone()).with_compression(false));
                let b = info.bbox;
                let mut descriptor = dictionary! {
                    "Type" => "FontDescriptor",
                    "FontName" => Object::Name(base.as_bytes().to_vec()),
                    "Flags" => 4,
                    "FontBBox" => vec![real(b[0]), real(b[1]), real(b[2]), real(b[3])],
                    "ItalicAngle" => real(info.italic_angle),
                    "Ascent" => real(info.ascent),
                    "Descent" => real(info.descent),
                    "CapHeight" => real(info.cap_height),
                    "StemV" => 80,
                };
                descriptor.set(
                    if info.is_cff {
                        "FontFile3"
                    } else {
                        "FontFile2"
                    },
                    file,
                );
                let descriptor = doc.add_object(descriptor);
                let mut w = Vec::new();
                let mut pairs: Vec<(u16, u16)> = subset.1.iter().map(|(g, c)| (*c, *g)).collect();
                pairs.sort_unstable();
                for (cid, gid) in pairs {
                    w.push(Object::Integer(cid as i64));
                    w.push(Object::Array(vec![real(info.advance(gid).round())]));
                }
                let mut cid_font = dictionary! {
                    "Type" => "Font",
                    "Subtype" => if info.is_cff { "CIDFontType0" } else { "CIDFontType2" },
                    "BaseFont" => Object::Name(base.as_bytes().to_vec()),
                    "CIDSystemInfo" => dictionary! {
                        "Registry" => Object::string_literal("Adobe"),
                        "Ordering" => Object::string_literal("Identity"),
                        "Supplement" => 0,
                    },
                    "FontDescriptor" => descriptor,
                    "W" => w,
                    "DW" => 0,
                };
                if !info.is_cff {
                    cid_font.set("CIDToGIDMap", Object::Name(b"Identity".to_vec()));
                }
                let cid_font = doc.add_object(cid_font);
                let font = doc.add_object(dictionary! {
                    "Type" => "Font",
                    "Subtype" => "Type0",
                    "BaseFont" => Object::Name(base.as_bytes().to_vec()),
                    "Encoding" => "Identity-H",
                    "DescendantFonts" => vec![Object::Reference(cid_font)],
                });
                Some((font, Some(subset)))
            }
        }
    }
}

#[cfg(test)]
mod tests;
