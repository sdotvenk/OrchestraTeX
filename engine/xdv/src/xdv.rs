//! A reader for XeTeX's extended DVI (XDV) format.
//!
//! The reader walks a byte stream and reports what each page draws to a [`Sink`].
//! Positions are in DVI units (scaled points for TeX), measured right and down from
//! the DVI origin.

/// A font defined by `fnt_def` (TFM) or XeTeX's `define_native_font`.
#[derive(Clone, Debug, PartialEq)]
pub enum FontDef {
    Tfm {
        name: String,
        checksum: u32,
        size: i32,
        design_size: i32,
    },
    Native {
        path: String,
        index: u32,
        size: i32,
        flags: u16,
        rgba: Option<u32>,
        extend: f64,
        slant: f64,
        embolden: f64,
    },
}

pub const FLAG_VERTICAL: u16 = 0x0100;
const FLAG_COLORED: u16 = 0x0200;
const FLAG_EXTEND: u16 = 0x1000;
const FLAG_SLANT: u16 = 0x2000;
const FLAG_EMBOLDEN: u16 = 0x4000;

/// A positioned glyph in a native font: glyph id and offset from the run origin.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Glyph {
    pub id: u16,
    pub dx: i32,
    pub dy: i32,
}

pub trait Sink {
    fn begin_page(&mut self, counts: [i32; 10]);
    fn end_page(&mut self);
    fn define_font(&mut self, number: u32, def: FontDef);
    /// Draw character `code` of a TFM font and return its advance width.
    fn char(&mut self, font: u32, code: u32, h: i32, v: i32) -> i32;
    fn glyphs(&mut self, font: u32, h: i32, v: i32, glyphs: &[Glyph]);
    fn rule(&mut self, h: i32, v: i32, width: i32, height: i32);
    fn special(&mut self, h: i32, v: i32, text: &[u8]);
}

#[derive(Debug, PartialEq)]
pub struct Error(pub String);

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], Error> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|end| *end <= self.data.len())
            .ok_or_else(|| Error(format!("truncated XDV at byte {}", self.pos)))?;
        let out = &self.data[self.pos..end];
        self.pos = end;
        Ok(out)
    }

    fn unsigned(&mut self, n: usize) -> Result<u32, Error> {
        Ok(self
            .take(n)?
            .iter()
            .fold(0u32, |acc, b| (acc << 8) | *b as u32))
    }

    fn signed(&mut self, n: usize) -> Result<i32, Error> {
        let raw = self.unsigned(n)?;
        let shift = 32 - 8 * n as u32;
        Ok(((raw << shift) as i32) >> shift)
    }

    fn fixed(&mut self) -> Result<f64, Error> {
        Ok(self.signed(4)? as f64 / 65536.0)
    }
}

/// Byte range of each complete page (`bop` through `eop`) in a stream.
pub fn page_ranges(data: &[u8]) -> Vec<std::ops::Range<usize>> {
    let mut pages = Vec::new();
    let mut walker = Walker::default();
    let mut sink = NullSink;
    let mut cursor = Cursor { data, pos: 0 };
    let mut start = None;
    while cursor.pos < data.len() {
        let at = cursor.pos;
        match walker.step(&mut cursor, &mut sink) {
            Ok(Step::BeginPage) => start = Some(at),
            Ok(Step::EndPage) => {
                if let Some(start) = start.take() {
                    pages.push(start..cursor.pos);
                }
            }
            Ok(Step::Postamble) | Err(_) => break,
            Ok(Step::Other) => {}
        }
    }
    pages
}

/// Interpret `data` (one or more pages, or a whole stream) into `sink`.
pub fn run(data: &[u8], sink: &mut dyn Sink) -> Result<(), Error> {
    let mut walker = Walker::default();
    let mut cursor = Cursor { data, pos: 0 };
    while cursor.pos < data.len() {
        if let Step::Postamble = walker.step(&mut cursor, sink)? {
            break;
        }
    }
    Ok(())
}

struct NullSink;

impl Sink for NullSink {
    fn begin_page(&mut self, _: [i32; 10]) {}
    fn end_page(&mut self) {}
    fn define_font(&mut self, _: u32, _: FontDef) {}
    fn char(&mut self, _: u32, _: u32, _: i32, _: i32) -> i32 {
        0
    }
    fn glyphs(&mut self, _: u32, _: i32, _: i32, _: &[Glyph]) {}
    fn rule(&mut self, _: i32, _: i32, _: i32, _: i32) {}
    fn special(&mut self, _: i32, _: i32, _: &[u8]) {}
}

#[derive(Clone, Copy, Default)]
struct Registers {
    h: i32,
    v: i32,
    w: i32,
    x: i32,
    y: i32,
    z: i32,
}

#[derive(Default)]
struct Walker {
    regs: Registers,
    stack: Vec<Registers>,
    font: u32,
}

enum Step {
    BeginPage,
    EndPage,
    Postamble,
    Other,
}

impl Walker {
    fn step(&mut self, c: &mut Cursor, sink: &mut dyn Sink) -> Result<Step, Error> {
        let op = c.unsigned(1)? as u8;
        let r = &mut self.regs;
        match op {
            0..=127 => {
                r.h += sink.char(self.font, op as u32, r.h, r.v);
            }
            128..=131 => {
                let code = c.unsigned((op - 127) as usize)?;
                r.h += sink.char(self.font, code, r.h, r.v);
            }
            132 | 137 => {
                let height = c.signed(4)?;
                let width = c.signed(4)?;
                if height > 0 && width > 0 {
                    sink.rule(r.h, r.v, width, height);
                }
                if op == 132 {
                    r.h += width;
                }
            }
            133..=136 => {
                let code = c.unsigned((op - 132) as usize)?;
                sink.char(self.font, code, r.h, r.v);
            }
            138 => {}
            139 => {
                let mut counts = [0; 10];
                for count in &mut counts {
                    *count = c.signed(4)?;
                }
                c.take(4)?;
                *r = Registers::default();
                self.stack.clear();
                sink.begin_page(counts);
                return Ok(Step::BeginPage);
            }
            140 => {
                sink.end_page();
                return Ok(Step::EndPage);
            }
            141 => self.stack.push(*r),
            142 => {
                if let Some(saved) = self.stack.pop() {
                    *r = saved;
                }
            }
            143..=146 => r.h += c.signed((op - 142) as usize)?,
            147 => r.h += r.w,
            148..=151 => {
                r.w = c.signed((op - 147) as usize)?;
                r.h += r.w;
            }
            152 => r.h += r.x,
            153..=156 => {
                r.x = c.signed((op - 152) as usize)?;
                r.h += r.x;
            }
            157..=160 => r.v += c.signed((op - 156) as usize)?,
            161 => r.v += r.y,
            162..=165 => {
                r.y = c.signed((op - 161) as usize)?;
                r.v += r.y;
            }
            166 => r.v += r.z,
            167..=170 => {
                r.z = c.signed((op - 166) as usize)?;
                r.v += r.z;
            }
            171..=234 => self.font = (op - 171) as u32,
            235..=238 => self.font = c.unsigned((op - 234) as usize)?,
            239..=242 => {
                let len = c.unsigned((op - 238) as usize)? as usize;
                let text = c.take(len)?;
                sink.special(r.h, r.v, text);
            }
            243..=246 => {
                let number = c.unsigned((op - 242) as usize)?;
                let checksum = c.unsigned(4)?;
                let size = c.signed(4)?;
                let design_size = c.signed(4)?;
                let area = c.unsigned(1)? as usize;
                let name = c.unsigned(1)? as usize;
                let bytes = c.take(area + name)?;
                sink.define_font(
                    number,
                    FontDef::Tfm {
                        name: String::from_utf8_lossy(&bytes[area..]).into_owned(),
                        checksum,
                        size,
                        design_size,
                    },
                );
            }
            247 => {
                c.take(13)?;
                let comment = c.unsigned(1)? as usize;
                c.take(comment)?;
            }
            248 | 249 => return Ok(Step::Postamble),
            252 => {
                let number = c.unsigned(4)?;
                let size = c.signed(4)?;
                let flags = c.unsigned(2)? as u16;
                let len = c.unsigned(1)? as usize;
                let path = String::from_utf8_lossy(c.take(len)?).into_owned();
                let index = c.unsigned(4)?;
                let rgba = if flags & FLAG_COLORED != 0 {
                    Some(c.unsigned(4)?)
                } else {
                    None
                };
                let extend = if flags & FLAG_EXTEND != 0 {
                    c.fixed()?
                } else {
                    1.0
                };
                let slant = if flags & FLAG_SLANT != 0 {
                    c.fixed()?
                } else {
                    0.0
                };
                let embolden = if flags & FLAG_EMBOLDEN != 0 {
                    c.fixed()?
                } else {
                    0.0
                };
                sink.define_font(
                    number,
                    FontDef::Native {
                        path,
                        index,
                        size,
                        flags,
                        rgba,
                        extend,
                        slant,
                        embolden,
                    },
                );
            }
            253 | 254 => {
                if op == 254 {
                    let chars = c.unsigned(2)? as usize;
                    c.take(chars * 2)?;
                }
                let width = c.signed(4)?;
                let count = c.unsigned(2)? as usize;
                let mut glyphs = Vec::with_capacity(count);
                for _ in 0..count {
                    let dx = c.signed(4)?;
                    let dy = c.signed(4)?;
                    glyphs.push(Glyph { id: 0, dx, dy });
                }
                for glyph in &mut glyphs {
                    glyph.id = c.unsigned(2)? as u16;
                }
                let r = &mut self.regs;
                sink.glyphs(self.font, r.h, r.v, &glyphs);
                r.h += width;
            }
            other => {
                return Err(Error(format!(
                    "unknown XDV opcode {other} at byte {}",
                    c.pos - 1
                )))
            }
        }
        Ok(Step::Other)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A tiny XDV writer for tests.
    #[derive(Default)]
    pub struct Writer(pub Vec<u8>);

    impl Writer {
        pub fn op(&mut self, op: u8) -> &mut Self {
            self.0.push(op);
            self
        }
        pub fn int(&mut self, n: usize, value: i64) -> &mut Self {
            for i in (0..n).rev() {
                self.0.push((value >> (8 * i)) as u8);
            }
            self
        }
        pub fn bytes(&mut self, bytes: &[u8]) -> &mut Self {
            self.0.extend_from_slice(bytes);
            self
        }
        pub fn preamble(&mut self) -> &mut Self {
            self.op(247)
                .op(7)
                .int(4, 25400000)
                .int(4, 473628672)
                .int(4, 1000)
                .op(0)
        }
        pub fn bop(&mut self) -> &mut Self {
            self.op(139);
            for _ in 0..11 {
                self.int(4, 0);
            }
            self
        }
        pub fn special(&mut self, text: &str) -> &mut Self {
            self.op(239).op(text.len() as u8).bytes(text.as_bytes())
        }
    }

    #[derive(Default)]
    struct Log(Vec<String>);

    impl Sink for Log {
        fn begin_page(&mut self, _: [i32; 10]) {
            self.0.push("bop".into());
        }
        fn end_page(&mut self) {
            self.0.push("eop".into());
        }
        fn define_font(&mut self, number: u32, def: FontDef) {
            self.0.push(format!("font {number} {def:?}"));
        }
        fn char(&mut self, font: u32, code: u32, h: i32, v: i32) -> i32 {
            self.0.push(format!("char {font} {code} {h} {v}"));
            100
        }
        fn glyphs(&mut self, font: u32, h: i32, v: i32, glyphs: &[Glyph]) {
            self.0.push(format!("glyphs {font} {h} {v} {glyphs:?}"));
        }
        fn rule(&mut self, h: i32, v: i32, width: i32, height: i32) {
            self.0.push(format!("rule {h} {v} {width} {height}"));
        }
        fn special(&mut self, h: i32, v: i32, text: &[u8]) {
            self.0
                .push(format!("special {h} {v} {}", String::from_utf8_lossy(text)));
        }
    }

    #[test]
    fn walks_pages_fonts_glyphs_and_movement() {
        let mut w = Writer::default();
        w.preamble().bop();
        w.op(252)
            .int(4, 3)
            .int(4, 10 << 16)
            .int(2, 0x1000)
            .op(5)
            .bytes(b"a.otf")
            .int(4, 0);
        w.int(4, 0x14000); // extend 1.25
        w.op(171 + 3);
        w.op(141).op(143).int(1, -5).op(158).int(2, 300);
        w.op(253)
            .int(4, 700)
            .int(2, 2)
            .int(4, 0)
            .int(4, 0)
            .int(4, 350)
            .int(4, -2)
            .int(2, 36)
            .int(2, 37);
        w.op(65).op(142);
        w.op(132).int(4, 10).int(4, 20).special("color pop").op(140);
        let start = w.0.len();
        w.bop().op(140).op(248);
        let mut log = Log::default();
        run(&w.0, &mut log).unwrap();
        assert_eq!(
            log.0,
            vec![
                "bop".to_string(),
                "font 3 Native { path: \"a.otf\", index: 0, size: 655360, flags: 4096, rgba: None, extend: 1.25, slant: 0.0, embolden: 0.0 }".into(),
                "glyphs 3 -5 300 [Glyph { id: 36, dx: 0, dy: 0 }, Glyph { id: 37, dx: 350, dy: -2 }]".into(),
                "char 3 65 695 300".into(),
                "rule 0 0 20 10".into(),
                "special 20 0 color pop".into(),
                "eop".into(),
                "bop".into(),
                "eop".into(),
            ]
        );
        let pages = page_ranges(&w.0);
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[1], start..start + 46);
        // A page that is still being written is not reported.
        assert_eq!(page_ranges(&w.0[..start + 10]).len(), 1);
    }
}
