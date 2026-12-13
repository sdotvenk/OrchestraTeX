//! C entry points for `xetex-pic.c`; the geometry lives in `orchestratex_xdv::pic`,
//! which replaces xdvipdfmx's GPL code with permissively licensed Rust.

/// C entry points used by `xetex-pic.c`.
pub mod ffi {
    use std::slice;

    /// # Safety
    /// `data` must point to `len` readable bytes.
    #[no_mangle]
    pub unsafe extern "C" fn ox_pdf_page_count(data: *const u8, len: usize) -> i32 {
        // SAFETY: guaranteed by the caller.
        orchestratex_xdv::pic::pdf_page_count(unsafe { slice::from_raw_parts(data, len) })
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
        match orchestratex_xdv::pic::pdf_page_box(data, page, box_type) {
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
        match orchestratex_xdv::pic::image_size_inches(data) {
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
