//! Font files: TFM metrics, dvips/pdfTeX map files, encodings, Type 1 programs,
//! and OpenType subsetting for embedding.

use std::collections::HashMap;

/// Widths and design size from a TFM file.
#[derive(Clone, Debug)]
pub struct Tfm {
    pub first: u32,
    pub last: u32,
    /// Width of each character from `first`, as a fraction of the font size.
    pub widths: Vec<f64>,
}

impl Tfm {
    pub fn parse(data: &[u8]) -> Option<Tfm> {
        let half = |i: usize| -> Option<usize> {
            Some(u16::from_be_bytes([*data.get(2 * i)?, *data.get(2 * i + 1)?]) as usize)
        };
        let word = |i: usize| -> Option<&[u8]> { data.get(4 * i..4 * i + 4) };
        let lh = half(1)?;
        let bc = half(2)?;
        let ec = half(3)?;
        let nw = half(4)?;
        if ec < bc && !(bc == ec + 1) {
            return None;
        }
        let char_base = 6 + lh;
        let count = (ec + 1).saturating_sub(bc);
        let width_base = char_base + count;
        let mut table = Vec::with_capacity(nw);
        for i in 0..nw {
            let w = word(width_base + i)?;
            table.push(i32::from_be_bytes([w[0], w[1], w[2], w[3]]) as f64 / (1 << 20) as f64);
        }
        let mut widths = Vec::with_capacity(count);
        for i in 0..count {
            let info = word(char_base + i)?;
            widths.push(*table.get(info[0] as usize).unwrap_or(&0.0));
        }
        Some(Tfm {
            first: bc as u32,
            last: ec as u32,
            widths,
        })
    }

    pub fn width(&self, code: u32) -> f64 {
        code.checked_sub(self.first)
            .and_then(|i| self.widths.get(i as usize))
            .copied()
            .unwrap_or(0.0)
    }

    /// TeX's width in scaled points for a font at `size`.
    pub fn width_sp(&self, code: u32, size: i32) -> i32 {
        (self.width(code) * size as f64).round() as i32
    }
}

/// One entry of a pdfTeX/dvips map file.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MapEntry {
    pub ps_name: Option<String>,
    pub font_file: Option<String>,
    pub encoding: Option<String>,
    pub slant: f64,
    pub extend: f64,
}

pub fn parse_map(text: &str) -> HashMap<String, MapEntry> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with(['%', '#', ';', '*']) {
            continue;
        }
        let mut tokens = Vec::new();
        let mut rest = line;
        while !rest.is_empty() {
            rest = rest.trim_start();
            if let Some(quoted) = rest.strip_prefix('"') {
                let end = quoted.find('"').unwrap_or(quoted.len());
                tokens.push(format!("\"{}", &quoted[..end]));
                rest = quoted.get(end + 1..).unwrap_or("");
            } else {
                let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
                tokens.push(rest[..end].to_string());
                rest = &rest[end..];
            }
        }
        let Some((tfm, others)) = tokens.split_first() else {
            continue;
        };
        let mut entry = MapEntry {
            extend: 1.0,
            ..Default::default()
        };
        let mut pending_file = false;
        for token in others {
            if let Some(special) = token.strip_prefix('"') {
                let words: Vec<&str> = special.split_whitespace().collect();
                for pair in words.windows(2) {
                    match pair[1] {
                        "SlantFont" => entry.slant = pair[0].parse().unwrap_or(0.0),
                        "ExtendFont" => entry.extend = pair[0].parse().unwrap_or(1.0),
                        _ => {}
                    }
                }
                continue;
            }
            let file = if token == "<" || token == "<<" || token == "<[" {
                pending_file = true;
                continue;
            } else if pending_file {
                pending_file = false;
                Some(token.as_str())
            } else {
                token
                    .strip_prefix("<<")
                    .or_else(|| token.strip_prefix("<["))
                    .or_else(|| token.strip_prefix('<'))
            };
            match file {
                Some(file) if file.to_ascii_lowercase().ends_with(".enc") => {
                    entry.encoding = Some(file.to_string())
                }
                Some(file) => entry.font_file = Some(file.to_string()),
                None if entry.ps_name.is_none() => entry.ps_name = Some(token.clone()),
                None => {}
            }
        }
        out.entry(tfm.clone()).or_insert(entry);
    }
    out
}

/// Glyph names of a PostScript encoding vector (`.enc` file).
pub fn parse_encoding(text: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut inside = false;
    for line in text.lines() {
        let line = line.split('%').next().unwrap_or("");
        let mut rest = line;
        while let Some(i) = rest.find(['[', ']', '/']) {
            let c = rest.as_bytes()[i];
            rest = &rest[i + 1..];
            match c {
                b'[' => inside = true,
                b']' => return names,
                _ if inside => {
                    let end = rest
                        .find(|c: char| c.is_whitespace() || "[]/{}()<>%".contains(c))
                        .unwrap_or(rest.len());
                    names.push(rest[..end].to_string());
                    rest = &rest[end..];
                }
                _ => {}
            }
        }
    }
    names
}

/// A Type 1 font program split into the three parts PDF embeds.
pub struct Type1 {
    pub data: Vec<u8>,
    pub lengths: [usize; 3],
    pub bbox: [f64; 4],
    pub italic_angle: f64,
    pub font_name: Option<String>,
}

impl Type1 {
    pub fn parse(file: &[u8]) -> Option<Type1> {
        let (data, lengths) = if file.first() == Some(&0x80) {
            let mut parts: [Vec<u8>; 3] = Default::default();
            let mut pos = 0;
            let mut seen_binary = false;
            while pos + 2 <= file.len() && file[pos] == 0x80 {
                let kind = file[pos + 1];
                if kind == 3 {
                    break;
                }
                let len = u32::from_le_bytes(file.get(pos + 2..pos + 6)?.try_into().ok()?) as usize;
                let body = file.get(pos + 6..pos + 6 + len)?;
                let slot = match (kind, seen_binary) {
                    (1, false) => 0,
                    (2, _) => {
                        seen_binary = true;
                        1
                    }
                    _ => 2,
                };
                parts[slot].extend_from_slice(body);
                pos += 6 + len;
            }
            let lengths = [parts[0].len(), parts[1].len(), parts[2].len()];
            (parts.concat(), lengths)
        } else {
            // PFA: clear text, hex eexec section, trailer.
            let text = file;
            let at = find(text, b"eexec")? + 5;
            let mut start = at;
            while start < text.len() && (text[start] == b'\r' || text[start] == b'\n') {
                start += 1;
            }
            let end = find(text, b"cleartomark")
                .map(|i| {
                    // Back up over the 512 zeros before cleartomark.
                    let mut j = i;
                    while j > start && (text[j - 1] == b'0' || text[j - 1].is_ascii_whitespace()) {
                        j -= 1;
                    }
                    j
                })
                .unwrap_or(text.len());
            let mut binary = Vec::new();
            let mut high = None;
            for b in &text[start..end] {
                let v = match b {
                    b'0'..=b'9' => b - b'0',
                    b'a'..=b'f' => b - b'a' + 10,
                    b'A'..=b'F' => b - b'A' + 10,
                    _ => continue,
                };
                match high.take() {
                    None => high = Some(v),
                    Some(h) => binary.push(h << 4 | v),
                }
            }
            let trailer = &text[end..];
            let mut data = text[..start].to_vec();
            let lengths = [start, binary.len(), trailer.len()];
            data.extend_from_slice(&binary);
            data.extend_from_slice(trailer);
            (data, lengths)
        };
        let clear = String::from_utf8_lossy(&data[..lengths[0]]);
        let bbox = clear
            .find("/FontBBox")
            .and_then(|i| {
                let rest = &clear[i + 9..];
                let nums: Vec<f64> = rest
                    .split(|c: char| c.is_whitespace() || "{}[]".contains(c))
                    .filter(|t| !t.is_empty())
                    .take(4)
                    .map(|t| t.parse().ok())
                    .collect::<Option<_>>()?;
                (nums.len() == 4).then(|| [nums[0], nums[1], nums[2], nums[3]])
            })
            .unwrap_or([0.0, -250.0, 1000.0, 750.0]);
        let italic_angle = clear
            .find("/ItalicAngle")
            .and_then(|i| clear[i + 12..].split_whitespace().next()?.parse().ok())
            .unwrap_or(0.0);
        let font_name = clear
            .find("/FontName")
            .and_then(|i| clear[i + 9..].split_whitespace().next())
            .map(|n| n.trim_start_matches('/').to_string());
        Some(Type1 {
            data,
            lengths,
            bbox,
            italic_angle,
            font_name,
        })
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Metrics of an OpenType/TrueType face needed for a PDF font descriptor.
#[derive(Clone, Debug)]
pub struct FaceInfo {
    pub units_per_em: f64,
    pub bbox: [f64; 4],
    pub ascent: f64,
    pub descent: f64,
    pub cap_height: f64,
    pub italic_angle: f64,
    pub is_cff: bool,
    pub ps_name: String,
    pub advances: Vec<u16>,
}

impl FaceInfo {
    pub fn parse(data: &[u8], index: u32) -> Option<FaceInfo> {
        let face = ttf_parser::Face::parse(data, index).ok()?;
        let upem = face.units_per_em() as f64;
        let scale = 1000.0 / upem;
        let b = face.global_bounding_box();
        let advances = (0..face.number_of_glyphs())
            .map(|g| face.glyph_hor_advance(ttf_parser::GlyphId(g)).unwrap_or(0))
            .collect();
        let ps_name = face
            .names()
            .into_iter()
            .find(|n| n.name_id == ttf_parser::name_id::POST_SCRIPT_NAME)
            .and_then(|n| {
                n.to_string()
                    .or_else(|| String::from_utf8(n.name.to_vec()).ok())
            })
            .unwrap_or_else(|| "Font".into())
            .chars()
            .filter(|c| c.is_ascii_graphic() && !"[](){}<>/%#".contains(*c))
            .collect();
        Some(FaceInfo {
            units_per_em: upem,
            bbox: [
                b.x_min as f64 * scale,
                b.y_min as f64 * scale,
                b.x_max as f64 * scale,
                b.y_max as f64 * scale,
            ],
            ascent: face.ascender() as f64 * scale,
            descent: face.descender() as f64 * scale,
            cap_height: face.capital_height().unwrap_or(face.ascender()) as f64 * scale,
            italic_angle: face.italic_angle() as f64,
            is_cff: face.tables().cff.is_some(),
            ps_name,
            advances,
        })
    }

    /// Advance of glyph `id` per 1000 units of em.
    pub fn advance(&self, id: u16) -> f64 {
        self.advances.get(id as usize).copied().unwrap_or(0) as f64 * 1000.0 / self.units_per_em
    }
}

/// Subset `glyphs` of a face. Returns the font program to embed and each original
/// glyph's new id, which is also its CID.
pub fn subset_face(
    data: &[u8],
    index: u32,
    is_cff: bool,
    glyphs: &[u16],
) -> Option<(Vec<u8>, HashMap<u16, u16>)> {
    let mut remapper = subsetter::GlyphRemapper::new();
    for g in glyphs {
        remapper.remap(*g);
    }
    let font = subsetter::subset(data, index, &remapper).ok()?;
    let map = glyphs
        .iter()
        .filter_map(|g| Some((*g, remapper.get(*g)?)))
        .collect();
    let program = if is_cff {
        table(&font, b"CFF ")?.to_vec()
    } else {
        font
    };
    Some((program, map))
}

/// A table of an OpenType file.
fn table<'a>(font: &'a [u8], tag: &[u8; 4]) -> Option<&'a [u8]> {
    let count = u16::from_be_bytes(font.get(4..6)?.try_into().ok()?) as usize;
    for i in 0..count {
        let record = font.get(12 + 16 * i..28 + 16 * i)?;
        if &record[..4] == tag {
            let offset = u32::from_be_bytes(record[8..12].try_into().ok()?) as usize;
            let len = u32::from_be_bytes(record[12..16].try_into().ok()?) as usize;
            return font.get(offset..offset + len);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_map_lines() {
        let map = parse_map(
            "% comment\n\
             cmr10 CMR10 <cmr10.pfb\n\
             ec-lmr10 LMRoman10-Regular \"enclmec ReEncodeFont\" <lm-ec.enc <lmr10.pfb\n\
             ptmro8r Times-Roman \"0.167 SlantFont TeXBase1Encoding ReEncodeFont\" <8r.enc < utmr8a.pfb\n",
        );
        assert_eq!(
            map["cmr10"],
            MapEntry {
                ps_name: Some("CMR10".into()),
                font_file: Some("cmr10.pfb".into()),
                encoding: None,
                slant: 0.0,
                extend: 1.0
            }
        );
        assert_eq!(map["ec-lmr10"].encoding.as_deref(), Some("lm-ec.enc"));
        assert_eq!(map["ptmro8r"].font_file.as_deref(), Some("utmr8a.pfb"));
        assert_eq!(map["ptmro8r"].slant, 0.167);
    }

    #[test]
    fn parses_encodings() {
        let names = parse_encoding("% x\n/Enc [ /grave/acute % c\n /.notdef\n/A ] def\n");
        assert_eq!(names, vec!["grave", "acute", ".notdef", "A"]);
    }

    #[test]
    fn splits_pfb_segments() {
        let mut pfb = vec![0x80, 1, 22, 0, 0, 0];
        pfb.extend_from_slice(b"/FontBBox{-1 -2 3 4} e");
        pfb.extend_from_slice(&[0x80, 2, 3, 0, 0, 0, 9, 9, 9]);
        pfb.extend_from_slice(&[0x80, 1, 2, 0, 0, 0, b'0', b'\n', 0x80, 3]);
        let t1 = Type1::parse(&pfb).unwrap();
        assert_eq!(t1.lengths, [22, 3, 2]);
        assert_eq!(t1.bbox, [-1.0, -2.0, 3.0, 4.0]);
    }
}
