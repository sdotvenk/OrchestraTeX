/* tectonic/xetex-core.h: core XeTeX types and #includes.
   Copyright 2016-2020 the Tectonic Project
   Licensed under the MIT License.
*/

#ifndef TECTONIC_XETEX_CORE_H
#define TECTONIC_XETEX_CORE_H

#include "tectonic_bridge_core.h"

/* ICU */
#include <unicode/utypes.h>
#include <unicode/platform.h> // defines U_IS_BIG_ENDIAN for us

/* fontconfig */
#ifndef XETEX_MAC
#include <fontconfig/fontconfig.h>
#endif

/* harfbuzz */
#include <harfbuzz/hb.h>
#include <harfbuzz/hb-ot.h>

/* Endianness foo */

#ifdef WORDS_BIGENDIAN
#define US_NATIVE_UTF16 UTF16BE
#define UTF16_NATIVE kForm_UTF16BE
#define NATIVE_UTF32 kForm_UTF32BE
#define UCNV_UTF32_NativeEndian UCNV_UTF32_BigEndian
#else
#define US_NATIVE_UTF16 UTF16LE
#define UTF16_NATIVE kForm_UTF16LE
#define NATIVE_UTF32 kForm_UTF32LE
#define UCNV_UTF32_NativeEndian UCNV_UTF32_LittleEndian
#endif

/* our typedefs */

typedef int32_t scaled_t;

typedef enum {
    SELECTOR_FILE_0 = 0,
    SELECTOR_FILE_15 = 15,
    SELECTOR_NO_PRINT = 16,
    SELECTOR_TERM_ONLY = 17,
    SELECTOR_LOG_ONLY = 18,
    SELECTOR_TERM_AND_LOG = 19,
    SELECTOR_PSEUDO = 20,
    SELECTOR_NEW_STRING = 21
} selector_t;

/* Misc */

#define FONT_FLAGS_COLORED  0x01
#define FONT_FLAGS_VERTICAL 0x02

/* Live checkpointing: every engine global lives in two named sections so one
 * snapshot copies all of TeX's scalar state, and engine frees are deferred while
 * snapshots may still reference the memory. */
#if !defined(__cplusplus) && !defined(TXP_NO_SECTIONS)
#if !defined(__clang__)
#error "The XeTeX engine must be built with clang for live checkpoints"
#endif
#if defined(__APPLE__)
/* Mach-O section names are "segment,section". */
#pragma clang section bss="__DATA,txp_bss" data="__DATA,txp_data"
#elif defined(_WIN32)
/* COFF has no linker-made start and stop symbols; xetex-live.c finds these
 * sections in the PE headers through txp_data_marker and txp_bss_marker. */
#pragma clang section bss="txpbss" data="txpdata"
#else
#pragma clang section bss="txp_bss" data="txp_data"
#endif
void txp_free(void *p);
#define free(p) txp_free(p)
#define mfree(p) (txp_free(p), (void *) NULL)
#endif
extern int txp_live;

#endif /* not TECTONIC_XETEX_CORE_H */
