//! Pictures for `pdf:image`: PNG, JPEG and pages of PDF files.
//!
//! Every picture is written as a form XObject that draws it at its natural size
//! with the lower-left corner at the origin.

use crate::{pic, FileKind, Resolver};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use std::collections::HashMap;
use std::sync::Arc;

enum Picture {
    Raster {
        width: u32,
        height: u32,
        color_space: &'static str,
        components: u8,
        data: Vec<u8>,
        filter: &'static str,
        alpha: Option<Vec<u8>>,
        natural: (f64, f64),
    },
    Pdf {
        doc: Arc<Document>,
        page: ObjectId,
        bbox: [f64; 4],
        matrix: [f64; 6],
        natural: (f64, f64),
    },
}

#[derive(Default)]
pub struct Images {
    keys: HashMap<(String, i32, i32), usize>,
    pictures: Vec<Option<Picture>>,
    documents: HashMap<String, Arc<Document>>,
}

impl Images {
    /// Load a picture; returns its index and natural size in PDF points.
    pub fn load(
        &mut self,
        resolver: &dyn Resolver,
        file: &str,
        page: i32,
        pagebox: Option<&str>,
    ) -> Option<(usize, (f64, f64))> {
        let box_type = pic::box_type(pagebox);
        let key = (file.to_string(), page, box_type);
        if let Some(&i) = self.keys.get(&key) {
            let natural = match self.pictures[i].as_ref()? {
                Picture::Raster { natural, .. } | Picture::Pdf { natural, .. } => *natural,
            };
            return Some((i, natural));
        }
        let picture = resolver
            .read(file, FileKind::Picture)
            .and_then(|(_, data)| self.decode(file, &data, page, box_type));
        let natural = match &picture {
            Some(Picture::Raster { natural, .. } | Picture::Pdf { natural, .. }) => Some(*natural),
            None => None,
        };
        self.pictures.push(picture);
        self.keys.insert(key, self.pictures.len() - 1);
        Some((self.pictures.len() - 1, natural?))
    }

    fn decode(&mut self, file: &str, data: &[u8], page: i32, box_type: i32) -> Option<Picture> {
        if data.starts_with(b"%PDF") || data.windows(5).take(1024).any(|w| w == b"%PDF-") {
            let doc = match self.documents.get(file) {
                Some(doc) => doc.clone(),
                None => {
                    let doc = Arc::new(Document::load_mem(data).ok()?);
                    self.documents.insert(file.to_string(), doc.clone());
                    doc
                }
            };
            let (id, bbox, m) = pic::page_geometry(&doc, page, box_type)?;
            let outer = pic::transformed_box(bbox, m);
            let matrix = [m[0], m[1], m[2], m[3], m[4] - outer[0], m[5] - outer[1]];
            return Some(Picture::Pdf {
                doc,
                page: id,
                bbox,
                matrix,
                natural: (outer[2] - outer[0], outer[3] - outer[1]),
            });
        }
        let (win, hin) = pic::image_size_inches(data)?;
        let natural = (win * 72.0, hin * 72.0);
        if data.starts_with(&[0xFF, 0xD8]) {
            let (width, height, components) = jpeg_info(data)?;
            // Large photos would be decoded by the viewer on every preview update.
            if components != 4 && width.max(height) > DOWNSCALE_ABOVE {
                if let Some(picture) = downscaled_jpeg(data, natural) {
                    return Some(picture);
                }
            }
            let color_space = match components {
                1 => "DeviceGray",
                4 => "DeviceCMYK",
                _ => "DeviceRGB",
            };
            return Some(Picture::Raster {
                width,
                height,
                color_space,
                components,
                data: data.to_vec(),
                filter: "DCTDecode",
                alpha: None,
                natural,
            });
        }
        if data.starts_with(b"\x89PNG") {
            let mut decoder = png::Decoder::new(std::io::Cursor::new(data));
            decoder
                .set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
            let mut reader = decoder.read_info().ok()?;
            let mut buf = vec![0; reader.output_buffer_size()?];
            let info = reader.next_frame(&mut buf).ok()?;
            buf.truncate(info.buffer_size());
            let (channels, has_alpha) = match info.color_type {
                png::ColorType::Grayscale => (1, false),
                png::ColorType::GrayscaleAlpha => (2, true),
                png::ColorType::Rgb => (3, false),
                png::ColorType::Rgba => (4, true),
                png::ColorType::Indexed => return None,
            };
            let color_channels = if has_alpha { channels - 1 } else { channels };
            let (buf, info_width, info_height) =
                fit_preview(buf, info.width, info.height, channels);
            let (color, alpha) = if has_alpha {
                let mut color = Vec::with_capacity(buf.len());
                let mut alpha = Vec::with_capacity(buf.len() / channels);
                for px in buf.chunks_exact(channels) {
                    color.extend_from_slice(&px[..color_channels]);
                    alpha.push(px[color_channels]);
                }
                (color, Some(alpha))
            } else {
                (buf, None)
            };
            return Some(Picture::Raster {
                width: info_width,
                height: info_height,
                color_space: if color_channels == 1 {
                    "DeviceGray"
                } else {
                    "DeviceRGB"
                },
                components: color_channels as u8,
                data: deflate(&color),
                filter: "FlateDecode",
                alpha: alpha.map(|a| deflate(&a)),
                natural,
            });
        }
        None
    }

    /// Write picture `index` as a form XObject.
    pub fn write(
        &self,
        index: usize,
        doc: &mut Document,
        _resources: ObjectId,
    ) -> Option<ObjectId> {
        match self.pictures.get(index)?.as_ref()? {
            Picture::Raster {
                width,
                height,
                color_space,
                components,
                data,
                filter,
                alpha,
                natural,
            } => {
                let _ = components;
                let mut dict = dictionary! {
                    "Type" => "XObject",
                    "Subtype" => "Image",
                    "Width" => *width as i64,
                    "Height" => *height as i64,
                    "ColorSpace" => *color_space,
                    "BitsPerComponent" => 8,
                    "Filter" => *filter,
                };
                if let Some(alpha) = alpha {
                    let mask = doc.add_object(
                        Stream::new(
                            dictionary! {
                                "Type" => "XObject",
                                "Subtype" => "Image",
                                "Width" => *width as i64,
                                "Height" => *height as i64,
                                "ColorSpace" => "DeviceGray",
                                "BitsPerComponent" => 8,
                                "Filter" => "FlateDecode",
                            },
                            alpha.clone(),
                        )
                        .with_compression(false),
                    );
                    dict.set("SMask", mask);
                }
                let image = doc.add_object(Stream::new(dict, data.clone()).with_compression(false));
                let (w, h) = *natural;
                let content = format!("q {} 0 0 {} 0 0 cm /I Do Q", w, h);
                Some(doc.add_object(Stream::new(
                    dictionary! {
                        "Type" => "XObject",
                        "Subtype" => "Form",
                        "BBox" => vec![0.into(), 0.into(), Object::Real(w), Object::Real(h)],
                        "Resources" => dictionary! { "XObject" => dictionary! { "I" => image } },
                    },
                    content.into_bytes(),
                )))
            }
            Picture::Pdf {
                doc: source,
                page,
                bbox,
                matrix,
                ..
            } => {
                let content = source.get_page_content(*page);
                let mut map = HashMap::new();
                let resources = pic::lookup(source, *page, b"Resources", true)
                    .map(|r| copy(source, r, doc, &mut map))
                    .unwrap_or_else(|| Object::Dictionary(Dictionary::new()));
                let real = |v: f64| Object::Real(v);
                let mut stream = Stream::new(
                    dictionary! {
                        "Type" => "XObject",
                        "Subtype" => "Form",
                        "BBox" => bbox.iter().map(|v| real(*v)).collect::<Vec<_>>(),
                        "Matrix" => matrix.iter().map(|v| real(*v)).collect::<Vec<_>>(),
                        "Resources" => resources,
                    },
                    content,
                );
                let _ = stream.compress();
                Some(doc.add_object(stream))
            }
        }
    }
}

/// Longest side, in pixels, of raster pictures in the preview. Larger pictures are
/// downscaled once when loaded: the preview never needs more, and the viewer
/// decodes every picture on the page again after each edit.
const MAX_PREVIEW_SIDE: u32 = 1600;
/// JPEGs are re-stored as compressed pixels, which take more space than the JPEG,
/// so only those big enough to be slow for the viewer to decode are downscaled.
const DOWNSCALE_ABOVE: u32 = 2400;

/// The size that fits `width`×`height` inside [`MAX_PREVIEW_SIDE`].
fn preview_size(width: u32, height: u32) -> (u32, u32) {
    let longest = width.max(height);
    if longest <= MAX_PREVIEW_SIDE {
        return (width, height);
    }
    let scale = MAX_PREVIEW_SIDE as f64 / longest as f64;
    (
        ((width as f64 * scale).round() as u32).max(1),
        ((height as f64 * scale).round() as u32).max(1),
    )
}

/// Downscale interleaved 8-bit pixels by averaging the source pixels under each
/// output pixel.
fn resample(src: &[u8], width: u32, height: u32, channels: usize, to: (u32, u32)) -> Vec<u8> {
    let (w, h) = (width as usize, height as usize);
    let (tw, th) = (to.0 as usize, to.1 as usize);
    let mut out = vec![0u8; tw * th * channels];
    let mut sums = vec![0u32; channels];
    for ty in 0..th {
        let y0 = ty * h / th;
        let y1 = ((ty + 1) * h / th).max(y0 + 1);
        for tx in 0..tw {
            let x0 = tx * w / tw;
            let x1 = ((tx + 1) * w / tw).max(x0 + 1);
            sums.iter_mut().for_each(|s| *s = 0);
            for y in y0..y1 {
                let row = &src[(y * w + x0) * channels..(y * w + x1) * channels];
                for px in row.chunks_exact(channels) {
                    for (s, v) in sums.iter_mut().zip(px) {
                        *s += *v as u32;
                    }
                }
            }
            let n = ((y1 - y0) * (x1 - x0)) as u32;
            let at = (ty * tw + tx) * channels;
            for (c, s) in sums.iter().enumerate() {
                out[at + c] = (s / n) as u8;
            }
        }
    }
    out
}

/// Pixels downscaled to fit the preview, with their new size.
fn fit_preview(buf: Vec<u8>, width: u32, height: u32, channels: usize) -> (Vec<u8>, u32, u32) {
    let to = preview_size(width, height);
    if to == (width, height) {
        return (buf, width, height);
    }
    (resample(&buf, width, height, channels, to), to.0, to.1)
}

/// A large gray or RGB JPEG decoded at a reduced size (the decoder can skip most
/// of the work at 1/2, 1/4 or 1/8 scale) and stored as compressed pixels.
fn downscaled_jpeg(data: &[u8], natural: (f64, f64)) -> Option<Picture> {
    let mut decoder = jpeg_decoder::Decoder::new(data);
    decoder.read_info().ok()?;
    let info = decoder.info()?;
    let (want_w, want_h) = preview_size(info.width as u32, info.height as u32);
    decoder.scale(want_w as u16, want_h as u16).ok()?;
    let pixels = decoder.decode().ok()?;
    let info = decoder.info()?;
    let (channels, color_space) = match info.pixel_format {
        jpeg_decoder::PixelFormat::L8 => (1, "DeviceGray"),
        jpeg_decoder::PixelFormat::RGB24 => (3, "DeviceRGB"),
        _ => return None,
    };
    let (pixels, width, height) =
        fit_preview(pixels, info.width as u32, info.height as u32, channels);
    Some(Picture::Raster {
        width,
        height,
        color_space,
        components: channels as u8,
        data: deflate(&pixels),
        filter: "FlateDecode",
        alpha: None,
        natural,
    })
}

pub(crate) fn deflate(data: &[u8]) -> Vec<u8> {
    use std::io::Write;
    let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    let _ = enc.write_all(data);
    enc.finish().unwrap_or_default()
}

/// Deep-copy an object from `src` into `dst`, renumbering references.
fn copy(
    src: &Document,
    obj: &Object,
    dst: &mut Document,
    map: &mut HashMap<ObjectId, ObjectId>,
) -> Object {
    match obj {
        Object::Reference(id) => {
            if let Some(new) = map.get(id) {
                return Object::Reference(*new);
            }
            let new = dst.new_object_id();
            map.insert(*id, new);
            let copied = match src.get_object(*id) {
                Ok(o) => copy(src, o, dst, map),
                Err(_) => Object::Null,
            };
            dst.objects.insert(new, copied);
            Object::Reference(new)
        }
        Object::Array(items) => {
            Object::Array(items.iter().map(|i| copy(src, i, dst, map)).collect())
        }
        Object::Dictionary(d) => Object::Dictionary(copy_dict(src, d, dst, map)),
        Object::Stream(s) => {
            let mut stream = Stream::new(copy_dict(src, &s.dict, dst, map), s.content.clone());
            stream.allows_compression = false;
            Object::Stream(stream)
        }
        other => other.clone(),
    }
}

fn copy_dict(
    src: &Document,
    d: &Dictionary,
    dst: &mut Document,
    map: &mut HashMap<ObjectId, ObjectId>,
) -> Dictionary {
    let mut out = Dictionary::new();
    for (k, v) in d.iter() {
        if k == b"Parent" || k == b"Annots" || k == b"StructParents" {
            continue;
        }
        out.set(k.clone(), copy(src, v, dst, map));
    }
    out
}

/// Width, height and component count from a JPEG's start-of-frame marker.
fn jpeg_info(data: &[u8]) -> Option<(u32, u32, u8)> {
    let mut pos = 2;
    while pos + 4 <= data.len() {
        if data[pos] != 0xFF {
            pos += 1;
            continue;
        }
        let marker = data[pos + 1];
        if marker == 0xD8 || (0xD0..=0xD7).contains(&marker) || marker == 0x01 || marker == 0xFF {
            pos += if marker == 0xFF { 1 } else { 2 };
            continue;
        }
        let len = u16::from_be_bytes([data[pos + 2], *data.get(pos + 3)?]) as usize;
        if matches!(marker, 0xC0..=0xCF) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            let body = data.get(pos + 4..pos + 2 + len)?;
            let height = u16::from_be_bytes([body[1], body[2]]) as u32;
            let width = u16::from_be_bytes([body[3], body[4]]) as u32;
            return Some((width, height, body[5]));
        }
        pos += 2 + len;
    }
    None
}
