//! Picture sizes for `\XeTeXpicfile` and `\XeTeXpdffile`.
//!
//! Upstream XeTeX reads these with xdvipdfmx's C code, which is GPL. This module
//! replaces it with permissively licensed Rust (lopdf and imagesize) so the engine
//! stays MIT. The geometry follows xdvipdfmx: the chosen page box is clipped to the
//! MediaBox and transformed by the page's `/Rotate`.

use lopdf::{Document, Object, ObjectId};

/// XeTeX's `pdfbox_*` values from `xetex-ext.h`.
const PDFBOX_CROP: i32 = 1;
const PDFBOX_MEDIA: i32 = 2;
const PDFBOX_BLEED: i32 = 3;
const PDFBOX_TRIM: i32 = 4;
const PDFBOX_ART: i32 = 5;

fn number(object: &Object) -> Option<f64> {
    match object {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(r) => Some(*r as f64),
        _ => None,
    }
}

fn resolve<'a>(doc: &'a Document, object: &'a Object) -> &'a Object {
    match object {
        Object::Reference(id) => doc.get_object(*id).unwrap_or(object),
        other => other,
    }
}

fn rect(doc: &Document, object: &Object) -> Option<[f64; 4]> {
    let array = resolve(doc, object).as_array().ok()?;
    if array.len() != 4 {
        return None;
    }
    let mut out = [0.0; 4];
    for (slot, value) in out.iter_mut().zip(array) {
        *slot = number(resolve(doc, value))?;
    }
    Some(out)
}

/// Look up `key` on the page or, for inheritable keys, its ancestors.
fn lookup<'a>(doc: &'a Document, page: ObjectId, key: &[u8], inherit: bool) -> Option<&'a Object> {
    let mut current = doc.get_dictionary(page).ok()?;
    for _ in 0..64 {
        if let Ok(value) = current.get(key) {
            return Some(value);
        }
        if !inherit {
            return None;
        }
        let parent = current.get(b"Parent").ok()?.as_reference().ok()?;
        current = doc.get_dictionary(parent).ok()?;
    }
    None
}

/// Number of pages, or 0 if the data is not a readable PDF.
pub fn pdf_page_count(data: &[u8]) -> i32 {
    Document::load_mem(data).map_or(0, |doc| doc.get_pages().len() as i32)
}

/// The rotated page box in PDF points as `[llx, lly, urx, ury]`.
pub fn pdf_page_box(data: &[u8], page: i32, box_type: i32) -> Option<[f64; 4]> {
    let doc = Document::load_mem(data).ok()?;
    let pages = doc.get_pages();
    let count = pages.len() as i32;
    let mut page = page;
    if page > count {
        page = count;
    }
    if page < 0 {
        page = count + 1 + page;
    }
    if page < 1 {
        page = 1;
    }
    let id = *pages.get(&(page as u32))?;

    let media = rect(&doc, lookup(&doc, id, b"MediaBox", true)?)?;
    let crop = lookup(&doc, id, b"CropBox", true).and_then(|o| rect(&doc, o)).unwrap_or(media);
    let page_box = |key: &[u8]| lookup(&doc, id, key, false).and_then(|o| rect(&doc, o)).unwrap_or(crop);
    let mut bbox = match box_type {
        PDFBOX_MEDIA => media,
        PDFBOX_BLEED => page_box(b"BleedBox"),
        PDFBOX_TRIM => page_box(b"TrimBox"),
        PDFBOX_ART => page_box(b"ArtBox"),
        PDFBOX_CROP | _ => crop,
    };
    // Clip to the MediaBox, as xdvipdfmx does for XDV input.
    bbox[0] = bbox[0].max(media[0]);
    bbox[1] = bbox[1].max(media[1]);
    bbox[2] = bbox[2].min(media[2]);
    bbox[3] = bbox[3].min(media[3]);

    let rotate = lookup(&doc, id, b"Rotate", true)
        .and_then(|o| number(resolve(&doc, o)))
        .unwrap_or(0.0) as i64;
    let [llx, lly, urx, ury] = bbox;
    // (a, b, c, d, e, f) as in xdvipdfmx's set_transform_matrix.
    let m = match rotate.rem_euclid(360) {
        90 => (0.0, -1.0, 1.0, 0.0, llx - lly, lly + urx),
        180 => (-1.0, 0.0, 0.0, -1.0, llx + urx, lly + ury),
        270 => (0.0, 1.0, -1.0, 0.0, llx + ury, lly - llx),
        _ => (1.0, 0.0, 0.0, 1.0, 0.0, 0.0),
    };
    let corners = [(llx, lly), (urx, lly), (urx, ury), (llx, ury)]
        .map(|(x, y)| (x * m.0 + y * m.2 + m.4, x * m.1 + y * m.3 + m.5));
    let xs = corners.map(|c| c.0);
    let ys = corners.map(|c| c.1);
    let min = |v: [f64; 4]| v.into_iter().fold(f64::INFINITY, f64::min);
    let max = |v: [f64; 4]| v.into_iter().fold(f64::NEG_INFINITY, f64::max);
    Some([min(xs), min(ys), max(xs), max(ys)])
}

/// Pixels per inch from the file's own metadata, defaulting to 72 like xdvipdfmx.
fn density(data: &[u8]) -> (f64, f64) {
    const DEFAULT: (f64, f64) = (72.0, 72.0);
    // PNG pHYs chunk, unit 1 = metre.
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        let mut pos = 8;
        while pos + 8 <= data.len() {
            let len = u32::from_be_bytes(data[pos..pos + 4].try_into().unwrap()) as usize;
            let kind = &data[pos + 4..pos + 8];
            if kind == b"pHYs" && pos + 8 + 9 <= data.len() {
                let body = &data[pos + 8..pos + 17];
                let x = u32::from_be_bytes(body[0..4].try_into().unwrap()) as f64;
                let y = u32::from_be_bytes(body[4..8].try_into().unwrap()) as f64;
                if body[8] == 1 && x > 0.0 && y > 0.0 {
                    return (x * 0.0254, y * 0.0254);
                }
                return DEFAULT;
            }
            if kind == b"IDAT" || kind == b"IEND" {
                break;
            }
            pos += 12 + len;
        }
        return DEFAULT;
    }
    // JPEG JFIF APP0: units 1 = dots per inch, 2 = dots per cm.
    if data.starts_with(&[0xFF, 0xD8]) {
        let mut pos = 2;
        while pos + 4 <= data.len() && data[pos] == 0xFF {
            let marker = data[pos + 1];
            let len = u16::from_be_bytes([data[pos + 2], data[pos + 3]]) as usize;
            let body = &data[(pos + 4).min(data.len())..(pos + 2 + len).min(data.len())];
            if marker == 0xE0 && body.len() >= 12 && body.starts_with(b"JFIF\0") {
                let x = u16::from_be_bytes([body[8], body[9]]) as f64;
                let y = u16::from_be_bytes([body[10], body[11]]) as f64;
                return match body[7] {
                    1 if x > 0.0 && y > 0.0 => (x, y),
                    2 if x > 0.0 && y > 0.0 => (x * 2.54, y * 2.54),
                    _ => DEFAULT,
                };
            }
            if marker == 0xDA {
                break;
            }
            pos += 2 + len;
        }
        return DEFAULT;
    }
    // BMP info header pixels per metre.
    if data.starts_with(b"BM") && data.len() >= 46 {
        let x = i32::from_le_bytes(data[38..42].try_into().unwrap()) as f64;
        let y = i32::from_le_bytes(data[42..46].try_into().unwrap()) as f64;
        if x > 0.0 && y > 0.0 {
            return (x * 0.0254, y * 0.0254);
        }
    }
    DEFAULT
}

/// Image size in inches for PNG, JPEG and BMP files.
pub fn image_size_inches(data: &[u8]) -> Option<(f64, f64)> {
    let kind = imagesize::image_type(data).ok()?;
    if !matches!(
        kind,
        imagesize::ImageType::Png | imagesize::ImageType::Jpeg | imagesize::ImageType::Bmp
    ) {
        return None;
    }
    let size = imagesize::blob_size(data).ok()?;
    let (dx, dy) = density(data);
    Some((size.width as f64 / dx, size.height as f64 / dy))
}

/// C entry points used by `xetex-pic.c`.
pub mod ffi {
    use std::slice;

    /// # Safety
    /// `data` must point to `len` readable bytes.
    #[no_mangle]
    pub unsafe extern "C" fn ox_pdf_page_count(data: *const u8, len: usize) -> i32 {
        // SAFETY: guaranteed by the caller.
        super::pdf_page_count(unsafe { slice::from_raw_parts(data, len) })
    }

    /// Writes `[llx, lly, urx, ury]` to `out`. Returns 0 on success.
    ///
    /// # Safety
    /// `data` must point to `len` readable bytes and `out` to four writable doubles.
    #[no_mangle]
    pub unsafe extern "C" fn ox_pdf_page_box(
        data: *const u8,
        len: usize,
        page: i32,
        box_type: i32,
        out: *mut f64,
    ) -> i32 {
        // SAFETY: guaranteed by the caller.
        let data = unsafe { slice::from_raw_parts(data, len) };
        match super::pdf_page_box(data, page, box_type) {
            Some(rect) => {
                // SAFETY: guaranteed by the caller.
                unsafe { std::ptr::copy_nonoverlapping(rect.as_ptr(), out, 4) };
                0
            }
            None => -1,
        }
    }

    /// Writes the size in inches. Returns 0 on success.
    ///
    /// # Safety
    /// `data` must point to `len` readable bytes; `width` and `height` must be writable.
    #[no_mangle]
    pub unsafe extern "C" fn ox_image_size_inches(
        data: *const u8,
        len: usize,
        width: *mut f64,
        height: *mut f64,
    ) -> i32 {
        // SAFETY: guaranteed by the caller.
        let data = unsafe { slice::from_raw_parts(data, len) };
        match super::image_size_inches(data) {
            Some((w, h)) => {
                // SAFETY: guaranteed by the caller.
                unsafe {
                    *width = w;
                    *height = h;
                }
                0
            }
            None => 1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one_page_pdf(media: [i64; 4], rotate: Option<i64>) -> Vec<u8> {
        use lopdf::{dictionary, Object, Stream};
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let content = doc.add_object(Stream::new(dictionary! {}, Vec::new()));
        let mut page = dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content,
        };
        if let Some(r) = rotate {
            page.set("Rotate", r);
        }
        let page_id = doc.add_object(page);
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![page_id.into()],
                "Count" => 1,
                "MediaBox" => media.iter().map(|&v| Object::Integer(v)).collect::<Vec<_>>(),
            }),
        );
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    #[test]
    fn reads_inherited_media_box_and_rotation() {
        let pdf = one_page_pdf([0, 0, 200, 100], None);
        assert_eq!(pdf_page_count(&pdf), 1);
        assert_eq!(pdf_page_box(&pdf, 1, PDFBOX_CROP), Some([0.0, 0.0, 200.0, 100.0]));
        let rotated = one_page_pdf([0, 0, 200, 100], Some(90));
        let [llx, lly, urx, ury] = pdf_page_box(&rotated, 1, PDFBOX_MEDIA).unwrap();
        assert_eq!((urx - llx, ury - lly), (100.0, 200.0));
        assert_eq!(pdf_page_count(b"not a pdf"), 0);
    }

    #[test]
    fn png_size_uses_its_physical_density() {
        // 1x1 PNG with a pHYs chunk of 11811 pixels per metre (300 dpi).
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        let chunk = |kind: &[u8], body: &[u8]| {
            let mut c = (body.len() as u32).to_be_bytes().to_vec();
            c.extend_from_slice(kind);
            c.extend_from_slice(body);
            c.extend_from_slice(&[0, 0, 0, 0]); // CRC is not checked
            c
        };
        png.extend(chunk(b"IHDR", &[0, 0, 0, 3, 0, 0, 0, 6, 8, 2, 0, 0, 0]));
        let mut phys = 11811u32.to_be_bytes().to_vec();
        phys.extend(11811u32.to_be_bytes());
        phys.push(1);
        png.extend(chunk(b"pHYs", &phys));
        png.extend(chunk(b"IEND", &[]));
        let (w, h) = image_size_inches(&png).unwrap();
        assert!((w - 3.0 / 300.0).abs() < 1e-4, "{w}");
        assert!((h - 6.0 / 300.0).abs() < 1e-4, "{h}");
    }
}
