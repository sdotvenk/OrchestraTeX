//! A small parser for the PDF object syntax used in `pdf:` specials, where `@name`
//! stands for a named object defined by another special.

use lopdf::{Dictionary, Object, ObjectId, StringFormat};
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq)]
pub enum Pobj {
    Null,
    Bool(bool),
    Int(i64),
    Real(f64),
    Name(Vec<u8>),
    Str(Vec<u8>),
    Array(Vec<Pobj>),
    Dict(Vec<(Vec<u8>, Pobj)>),
    Named(String),
    Ref(u32, u16),
}

pub struct Parser<'a> {
    pub data: &'a [u8],
    pub pos: usize,
}

fn is_delim(b: u8) -> bool {
    b.is_ascii_whitespace() || b"()<>[]{}/%".contains(&b)
}

impl<'a> Parser<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Parser { data, pos: 0 }
    }

    pub fn skip_ws(&mut self) {
        while let Some(&b) = self.data.get(self.pos) {
            if b.is_ascii_whitespace() || b == 0 {
                self.pos += 1;
            } else if b == b'%' {
                while self
                    .data
                    .get(self.pos)
                    .is_some_and(|b| *b != b'\n' && *b != b'\r')
                {
                    self.pos += 1;
                }
            } else {
                break;
            }
        }
    }

    pub fn rest(&self) -> &'a [u8] {
        &self.data[self.pos.min(self.data.len())..]
    }

    /// The next bare word (keyword, number or name without the slash).
    pub fn word(&mut self) -> Option<&'a str> {
        self.skip_ws();
        let start = self.pos;
        while self.data.get(self.pos).is_some_and(|b| !is_delim(*b)) {
            self.pos += 1;
        }
        (self.pos > start).then(|| std::str::from_utf8(&self.data[start..self.pos]).ok())?
    }

    pub fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.data.get(self.pos).copied()
    }

    pub fn number(&mut self) -> Option<f64> {
        let save = self.pos;
        let n = self.word().and_then(|w| w.parse().ok());
        if n.is_none() {
            self.pos = save;
        }
        n
    }

    pub fn object(&mut self) -> Option<Pobj> {
        match self.peek()? {
            b'/' => {
                self.pos += 1;
                let start = self.pos;
                while self.data.get(self.pos).is_some_and(|b| !is_delim(*b)) {
                    self.pos += 1;
                }
                Some(Pobj::Name(unescape_name(&self.data[start..self.pos])))
            }
            b'(' => self.literal_string().map(Pobj::Str),
            b'<' if self.data.get(self.pos + 1) == Some(&b'<') => {
                self.pos += 2;
                let mut entries = Vec::new();
                loop {
                    match self.peek()? {
                        b'>' => {
                            self.pos += 2;
                            return Some(Pobj::Dict(entries));
                        }
                        b'/' => {
                            let Pobj::Name(key) = self.object()? else {
                                return None;
                            };
                            let value = self.object()?;
                            entries.push((key, value));
                        }
                        _ => return None,
                    }
                }
            }
            b'<' => {
                self.pos += 1;
                let end = self.rest().iter().position(|b| *b == b'>')?;
                let hex: Vec<u8> = self.rest()[..end]
                    .iter()
                    .copied()
                    .filter(u8::is_ascii_hexdigit)
                    .collect();
                self.pos += end + 1;
                let mut out = Vec::new();
                for pair in hex.chunks(2) {
                    let s = std::str::from_utf8(pair).ok()?;
                    let v = u8::from_str_radix(s, 16).ok()?;
                    out.push(if pair.len() == 1 { v << 4 } else { v });
                }
                Some(Pobj::Str(out))
            }
            b'[' => {
                self.pos += 1;
                let mut items = Vec::new();
                loop {
                    if self.peek()? == b']' {
                        self.pos += 1;
                        return Some(Pobj::Array(items));
                    }
                    items.push(self.object()?);
                }
            }
            b'@' => {
                self.pos += 1;
                let word = self.word()?;
                Some(Pobj::Named(word.to_string()))
            }
            _ => {
                let word = self.word()?;
                match word {
                    "true" => Some(Pobj::Bool(true)),
                    "false" => Some(Pobj::Bool(false)),
                    "null" => Some(Pobj::Null),
                    _ => {
                        if let Ok(i) = word.parse::<i64>() {
                            // `n g R` reference?
                            let save = self.pos;
                            if let (Some(g), Some("R")) =
                                (self.word().and_then(|w| w.parse::<u16>().ok()), self.word())
                            {
                                return Some(Pobj::Ref(i as u32, g));
                            }
                            self.pos = save;
                            Some(Pobj::Int(i))
                        } else {
                            word.parse::<f64>().ok().map(Pobj::Real)
                        }
                    }
                }
            }
        }
    }

    fn literal_string(&mut self) -> Option<Vec<u8>> {
        self.pos += 1;
        let mut depth = 1;
        let mut out = Vec::new();
        while let Some(&b) = self.data.get(self.pos) {
            self.pos += 1;
            match b {
                b'\\' => {
                    let Some(&e) = self.data.get(self.pos) else {
                        break;
                    };
                    self.pos += 1;
                    match e {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'0'..=b'7' => {
                            let mut v = (e - b'0') as u32;
                            for _ in 0..2 {
                                match self.data.get(self.pos) {
                                    Some(d @ b'0'..=b'7') => {
                                        v = v * 8 + (d - b'0') as u32;
                                        self.pos += 1;
                                    }
                                    _ => break,
                                }
                            }
                            out.push(v as u8);
                        }
                        b'\r' | b'\n' => {}
                        other => out.push(other),
                    }
                }
                b'(' => {
                    depth += 1;
                    out.push(b);
                }
                b')' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(out);
                    }
                    out.push(b);
                }
                _ => out.push(b),
            }
        }
        Some(out)
    }
}

fn unescape_name(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'#' && i + 2 < raw.len() {
            if let Ok(v) =
                u8::from_str_radix(std::str::from_utf8(&raw[i + 1..i + 3]).unwrap_or("x"), 16)
            {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(raw[i]);
        i += 1;
    }
    out
}

pub fn parse(data: &[u8]) -> Option<Pobj> {
    Parser::new(data).object()
}

/// Convert to a lopdf object, resolving `@name` through `names`. Unknown names and
/// references into the source document become null.
pub fn to_lopdf(obj: &Pobj, names: &HashMap<String, ObjectId>) -> Object {
    match obj {
        Pobj::Null | Pobj::Ref(..) => Object::Null,
        Pobj::Bool(b) => Object::Boolean(*b),
        Pobj::Int(i) => Object::Integer(*i),
        Pobj::Real(r) => Object::Real(*r),
        Pobj::Name(n) => Object::Name(n.clone()),
        Pobj::Str(s) => Object::String(s.clone(), StringFormat::Literal),
        Pobj::Array(items) => Object::Array(items.iter().map(|i| to_lopdf(i, names)).collect()),
        Pobj::Dict(entries) => {
            let mut dict = Dictionary::new();
            for (k, v) in entries {
                dict.set(k.clone(), to_lopdf(v, names));
            }
            Object::Dictionary(dict)
        }
        Pobj::Named(name) => names
            .get(name)
            .map(|id| Object::Reference(*id))
            .unwrap_or(Object::Null),
    }
}

/// Named objects mentioned anywhere in `obj`.
pub fn named_refs<'a>(obj: &'a Pobj, out: &mut Vec<&'a str>) {
    match obj {
        Pobj::Named(n) => out.push(n),
        Pobj::Array(items) => items.iter().for_each(|i| named_refs(i, out)),
        Pobj::Dict(entries) => entries.iter().for_each(|(_, v)| named_refs(v, out)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_special_objects() {
        let obj = parse(b"<< /ColorSpace @pgfcolorspaces /A [1 -2.5 (x\\(y\\)) <414> true 3 0 R] /N#20x null >>").unwrap();
        assert_eq!(
            obj,
            Pobj::Dict(vec![
                (b"ColorSpace".to_vec(), Pobj::Named("pgfcolorspaces".into())),
                (
                    b"A".to_vec(),
                    Pobj::Array(vec![
                        Pobj::Int(1),
                        Pobj::Real(-2.5),
                        Pobj::Str(b"x(y)".to_vec()),
                        Pobj::Str(b"A@".to_vec()),
                        Pobj::Bool(true),
                        Pobj::Ref(3, 0)
                    ])
                ),
                (b"N x".to_vec(), Pobj::Null),
            ])
        );
        let mut names = HashMap::new();
        names.insert("pgfcolorspaces".to_string(), (7, 0));
        let converted = to_lopdf(&obj, &names);
        assert_eq!(
            converted.as_dict().unwrap().get(b"ColorSpace").unwrap(),
            &Object::Reference((7, 0))
        );
    }
}
