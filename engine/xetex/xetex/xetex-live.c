/* xetex-live.c: in-process checkpoint and rollback for live preview.
 *
 * After every page TeX ships, main_control reaches the top of its loop with all
 * typesetting state in globals. We snapshot that state there:
 *
 *   - the engine's scalar globals, which a section pragma in xetex-core.h places
 *     in the txp_data and txp_bss sections;
 *   - the dynamically allocated arrays (mem, eqtb, the hash, string pool, font
 *     tables, stacks, the DVI buffer);
 *   - the UFILE records and read positions of the input files open at that point.
 *
 * Each snapshot stores only the 4 KiB chunks that differ from a baseline taken at
 * the first checkpoint, sharing unchanged chunks with the previous snapshot.
 * Restoring copies back only the chunks that differ from the current state.
 *
 * The driver supplies two hooks. on_checkpoint runs after each snapshot; on_end runs
 * when the document finishes. Either may return a snapshot index to roll back to
 * (after it has changed the inputs and truncated the outputs), or -1 to carry on.
 */

#define TXP_NO_SECTIONS 1
#if defined(_WIN32)
/* Before the engine headers, whose macros (INPUT, ...) clash with windows.h. */
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define NOUSER
#define NOGDI
#include <windows.h>
#endif
#include "xetex-core.h"
#include "xetex-xetexd.h"
#include "xetex-io.h"

#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>
#include <signal.h>
#if !defined(_WIN32)
#include <sys/mman.h>
#include <unistd.h>
#endif

/* Entry points used by the engine and the Rust driver. */
extern bool txp_resuming, txp_input_opened;
extern size_t txp_stat_snapshot_bytes, txp_stat_tracked_bytes, txp_stat_last_dirty_pages;
extern double txp_stat_last_checkpoint_ms, txp_stat_last_restore_ms;
typedef int (*txp_checkpoint_hook)(int index, int pages);
typedef int (*txp_end_hook)(int pages);
typedef int (*txp_want_hook)(void);
void txp_free(void *p);
bool txp_want_checkpoint(void);
void txp_set_want_hook(txp_want_hook want);
void txp_set_hooks(txp_checkpoint_hook checkpoint, txp_end_hook end);
void txp_checkpoint(void);
int txp_wait_at_end(void);
size_t txp_dvi_total(void);
size_t txp_dvi_pending(unsigned char *out, size_t cap);

int txp_live = 0;
bool txp_resuming = false;
bool txp_input_opened = false;

static txp_checkpoint_hook on_checkpoint = NULL;
static txp_end_hook on_end = NULL;
static txp_want_hook want_checkpoint = NULL;

#if defined(_WIN32)
/* Found in the PE section table at startup; see find_engine_sections. */
static char *win_data_start, *win_data_stop, *win_bss_start, *win_bss_stop;
#define DATA_START (win_data_start)
#define DATA_STOP (win_data_stop)
#define BSS_START (win_bss_start)
#define BSS_STOP (win_bss_stop)
#elif defined(__APPLE__)
extern char txp_data_start __asm("section$start$__DATA$txp_data");
extern char txp_data_stop __asm("section$end$__DATA$txp_data");
extern char txp_bss_start __asm("section$start$__DATA$txp_bss");
extern char txp_bss_stop __asm("section$end$__DATA$txp_bss");
#define DATA_START (&txp_data_start)
#define DATA_STOP (&txp_data_stop)
#define BSS_START (&txp_bss_start)
#define BSS_STOP (&txp_bss_stop)
#else
extern char __start_txp_data[], __stop_txp_data[];
extern char __start_txp_bss[], __stop_txp_bss[];
#define DATA_START (__start_txp_data)
#define DATA_STOP (__stop_txp_data)
#define BSS_START (__start_txp_bss)
#define BSS_STOP (__stop_txp_bss)
#endif


void txp_shipout_region(void **ptr, size_t *len);

#define MAX_REGIONS 96
#define MAX_SNAPSHOTS 4096
#define MAX_FILES 64
/* The VM page size: 4 KiB on x86, 16 KiB on Apple silicon. */
static size_t txp_page_size = 4096;
#define PAGE txp_page_size
/* Regions at least this large get write-protected interiors; smaller ones are
 * copied at every checkpoint. */
#define PROTECT_MIN (4 * PAGE)

typedef struct {
    unsigned char *ptr;
    size_t len;
} region_t;

/* A unit is the part of one region that falls in one OS page. */
typedef struct {
    unsigned char *ptr;
    unsigned short len;
    int page; /* index into pages[], or -1 if the unit is copied every time */
} unit_t;

typedef struct {
    int refs;
    unsigned short len;
    unsigned char data[];
} chunk_t;

typedef struct {
    UFILE *file;
    UFILE record;
    size_t position;
} open_file_t;

typedef struct {
    chunk_t **chunks; /* one per unit; NULL means the baseline */
    open_file_t files[MAX_FILES];
    int nfiles;
} snapshot_t;

static region_t regions[MAX_REGIONS];
static int nregions = 0;

static unit_t *units = NULL;
static size_t nunits = 0;
static unsigned char **baseline = NULL;

static uintptr_t *pages = NULL;   /* sorted, protected page addresses */
static size_t npages = 0;
static volatile sig_atomic_t *page_dirty = NULL;
static size_t *dirty_list = NULL; /* pages made writable since the last checkpoint */
static volatile size_t ndirty = 0;
static size_t *unit_first = NULL; /* first unit of each protected page */
static volatile sig_atomic_t *page_captured = NULL; /* baseline copied yet? */

static snapshot_t *snapshots[MAX_SNAPSHOTS];
static int nsnapshots = 0;
#if !defined(_WIN32)
static struct sigaction previous_segv;
static struct sigaction previous_bus;
#endif

/* The operating system calls the write barrier needs. */
#if defined(_WIN32)
static void
protect_read_only(uintptr_t start, size_t len)
{
    DWORD old;
    if (VirtualProtect((void *) start, len, PAGE_READONLY, &old))
        return;
    /* A run can span two heap allocations, which VirtualProtect refuses. */
    for (size_t off = 0; off < len; off += PAGE)
        VirtualProtect((void *) (start + off), PAGE, PAGE_READONLY, &old);
}

static void
make_writable(uintptr_t page)
{
    DWORD old;
    VirtualProtect((void *) page, PAGE, PAGE_READWRITE, &old);
}

static size_t
os_page_size(void)
{
    SYSTEM_INFO info;
    GetSystemInfo(&info);
    return info.dwPageSize;
}

static void *
reserve_zeroed(size_t len)
{
    /* Committed pages stay untouched, and so not resident, until written. */
    return VirtualAlloc(NULL, len, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
}

/* The PE section of this module that holds `address`. */
static bool
module_section(const void *address, char **start, char **stop)
{
    HMODULE module = NULL;
    if (!GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                                GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            (LPCSTR) address, &module))
        return false;
    unsigned char *base = (unsigned char *) module;
    IMAGE_NT_HEADERS *nt = (IMAGE_NT_HEADERS *) (base + ((IMAGE_DOS_HEADER *) base)->e_lfanew);
    IMAGE_SECTION_HEADER *section = IMAGE_FIRST_SECTION(nt);
    for (unsigned i = 0; i < nt->FileHeader.NumberOfSections; i++, section++) {
        unsigned char *lo = base + section->VirtualAddress;
        unsigned char *hi = lo + section->Misc.VirtualSize;
        if ((const unsigned char *) address >= lo && (const unsigned char *) address < hi) {
            *start = (char *) lo;
            *stop = (char *) hi;
            return true;
        }
    }
    return false;
}

extern int txp_data_marker, txp_bss_marker;

static void
find_engine_sections(void)
{
    if (!module_section(&txp_data_marker, &win_data_start, &win_data_stop) ||
        !module_section(&txp_bss_marker, &win_bss_start, &win_bss_stop))
        _tt_abort("txp: cannot find the engine's data sections");
    /* Clang may give both one section; snapshot it once. */
    if (win_bss_start == win_data_start)
        win_bss_start = win_bss_stop = NULL;
    /* txp_live is defined outside the engine sections. If it is inside, the
     * linker merged them with other data and snapshots would be wrong. */
    const char *outside = (const char *) &txp_live;
    if ((outside >= win_data_start && outside < win_data_stop) ||
        (outside >= win_bss_start && outside < win_bss_stop))
        _tt_abort("txp: the engine's sections were merged with other data");
}
#else
static void
protect_read_only(uintptr_t start, size_t len)
{
    mprotect((void *) start, len, PROT_READ);
}

static void
make_writable(uintptr_t page)
{
    mprotect((void *) page, PAGE, PROT_READ | PROT_WRITE);
}

static size_t
os_page_size(void)
{
    long size = sysconf(_SC_PAGESIZE);
    return size > 0 ? (size_t) size : 4096;
}

static void *
reserve_zeroed(size_t len)
{
    void *p = mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    return p == MAP_FAILED ? NULL : p;
}
#endif

/* Statistics the driver can read. */
size_t txp_stat_snapshot_bytes = 0;
size_t txp_stat_tracked_bytes = 0;
size_t txp_stat_last_dirty_pages = 0;
double txp_stat_last_checkpoint_ms = 0;
double txp_stat_last_restore_ms = 0;

void
txp_free(void *p)
{
    if (!txp_live)
        free(p);
}

/* Asked after TeX opens an input file: should we snapshot here too? This
 * gives edits before the first shipped page, such as a title or abstract, a
 * snapshot to roll back to. */
bool
txp_want_checkpoint(void)
{
    return want_checkpoint && want_checkpoint();
}

void
txp_set_want_hook(txp_want_hook want)
{
    want_checkpoint = want;
}

void
txp_set_hooks(txp_checkpoint_hook checkpoint, txp_end_hook end)
{
    on_checkpoint = checkpoint;
    on_end = end;
    txp_live = (checkpoint != NULL);
}

static void
add_region(void *ptr, size_t len)
{
    if (ptr == NULL || len == 0)
        return;
    if (nregions >= MAX_REGIONS)
        _tt_abort("txp: too many snapshot regions");
    regions[nregions].ptr = ptr;
    regions[nregions].len = len;
    nregions++;
    txp_stat_tracked_bytes += len;
}

#define ARRAY(p, n) add_region((void *) (p), ((size_t) (n) + 1) * sizeof(*(p)))

static long
find_page(uintptr_t page)
{
    size_t lo = 0, hi = npages;
    while (lo < hi) {
        size_t mid = (lo + hi) / 2;
        if (pages[mid] < page)
            lo = mid + 1;
        else if (pages[mid] > page)
            hi = mid;
        else
            return (long) mid;
    }
    return -1;
}

/* Protected pages keep their baseline lazily: the first write to a page copies
 * its untouched contents. Baseline memory is an untouched anonymous mapping, so
 * only pages the document actually writes become resident. */
static void
capture_baseline(size_t i)
{
    if (page_captured[i])
        return;
    for (size_t u = unit_first[i]; u < nunits && units[u].page == (int) i; u++)
        memcpy(baseline[u], units[u].ptr, units[u].len);
    page_captured[i] = 1;
}

/* A write hit a protected page: keep its baseline, then let the write through.
 * Returns false if the address is not one of ours. */
static bool
on_protected_write(uintptr_t address)
{
    uintptr_t page = address & ~(uintptr_t) (PAGE - 1);
    long i = pages ? find_page(page) : -1;

    if (i < 0)
        return false;
    if (!page_dirty[i]) {
        capture_baseline((size_t) i);
        page_dirty[i] = 1;
        dirty_list[ndirty++] = (size_t) i;
        make_writable(page);
    }
    /* Otherwise another fault on the same page got there first. */
    return true;
}

#if defined(_WIN32)
static LONG CALLBACK
on_access_violation(EXCEPTION_POINTERS *exception)
{
    EXCEPTION_RECORD *record = exception->ExceptionRecord;
    /* ExceptionInformation[0] is 1 for a write; [1] is the address. */
    if (record->ExceptionCode == EXCEPTION_ACCESS_VIOLATION && record->NumberParameters >= 2 &&
        record->ExceptionInformation[0] == 1 &&
        on_protected_write((uintptr_t) record->ExceptionInformation[1]))
        return EXCEPTION_CONTINUE_EXECUTION;
    return EXCEPTION_CONTINUE_SEARCH;
}
#else
static void
on_segv(int sig, siginfo_t *info, void *context)
{
    if (on_protected_write((uintptr_t) info->si_addr))
        return;
    /* macOS reports writes to protected pages as SIGBUS. */
    struct sigaction *previous = sig == SIGBUS ? &previous_bus : &previous_segv;
    if (previous->sa_flags & SA_SIGINFO)
        previous->sa_sigaction(sig, info, context);
    else if (previous->sa_handler != SIG_DFL && previous->sa_handler != SIG_IGN)
        previous->sa_handler(sig);
    else {
        signal(sig, SIG_DFL);
        raise(sig);
    }
}
#endif

static int
compare_uintptr(const void *a, const void *b)
{
    uintptr_t x = *(const uintptr_t *) a, y = *(const uintptr_t *) b;
    return x < y ? -1 : x > y;
}

static void
protect_all_clean(void)
{
    /* Coalesce runs of pages into few mprotect calls. */
    size_t i = 0;
    while (i < npages) {
        size_t j = i + 1;
        while (j < npages && pages[j] == pages[j - 1] + PAGE)
            j++;
        protect_read_only(pages[i], (j - i) * PAGE);
        i = j;
    }
}

static void
reprotect_dirty(void)
{
    for (size_t k = 0; k < ndirty; k++) {
        size_t i = dirty_list[k];
        page_dirty[i] = 0;
        protect_read_only(pages[i], PAGE);
    }
    ndirty = 0;
}

static void
build_units(void)
{
    size_t cap = 0, pcap = 0;

    txp_page_size = os_page_size();

    for (int r = 0; r < nregions; r++) {
        uintptr_t start = (uintptr_t) regions[r].ptr;
        uintptr_t end = start + regions[r].len;
        /* Interior pages belong to this region alone; edge pages may hold other
         * heap data, so they are copied every time instead of protected. */
        uintptr_t first_full = (start + PAGE - 1) & ~(uintptr_t) (PAGE - 1);
        uintptr_t last_full = end & ~(uintptr_t) (PAGE - 1);
        bool protect = regions[r].len >= PROTECT_MIN && last_full > first_full;
        uintptr_t p = start;

        while (p < end) {
            uintptr_t next = (p & ~(uintptr_t) (PAGE - 1)) + PAGE;
            if (next > end)
                next = end;
            if (nunits == cap) {
                cap = cap ? cap * 2 : 4096;
                units = xrealloc(units, cap * sizeof(unit_t));
            }
            units[nunits].ptr = (unsigned char *) p;
            units[nunits].len = (unsigned short) (next - p);
            units[nunits].page = -1;
            if (protect && p >= first_full && next <= last_full) {
                if (npages == pcap) {
                    pcap = pcap ? pcap * 2 : 4096;
                    pages = xrealloc(pages, pcap * sizeof(uintptr_t));
                }
                pages[npages++] = p;
                units[nunits].page = 0; /* fixed up below */
            }
            nunits++;
            p = next;
        }
    }

    qsort(pages, npages, sizeof(uintptr_t), compare_uintptr);
    page_dirty = xcalloc(npages ? npages : 1, sizeof(sig_atomic_t));
    dirty_list = xmalloc((npages ? npages : 1) * sizeof(size_t));
    unit_first = xmalloc((npages ? npages : 1) * sizeof(size_t));
    for (size_t u = 0; u < nunits; u++) {
        if (units[u].page >= 0) {
            long i = find_page((uintptr_t) units[u].ptr);
            units[u].page = (int) i;
            unit_first[i] = u;
        }
    }

    page_captured = xcalloc(npages ? npages : 1, sizeof(sig_atomic_t));
    baseline = xmalloc(nunits * sizeof(unsigned char *));
    size_t protected_bytes = npages * PAGE;
    unsigned char *lazy = protected_bytes ? reserve_zeroed(protected_bytes) : NULL;
    if (protected_bytes && lazy == NULL)
        _tt_abort("txp: cannot reserve baseline memory");
    for (size_t u = 0; u < nunits; u++) {
        if (units[u].page >= 0) {
            baseline[u] = lazy + (size_t) units[u].page * PAGE;
        } else {
            baseline[u] = xmalloc(units[u].len);
            memcpy(baseline[u], units[u].ptr, units[u].len);
        }
    }

#if defined(_WIN32)
    AddVectoredExceptionHandler(1, on_access_violation);
#else
    struct sigaction action;
    memset(&action, 0, sizeof(action));
    action.sa_sigaction = on_segv;
    action.sa_flags = SA_SIGINFO | SA_NODEFER;
    sigemptyset(&action.sa_mask);
    sigaction(SIGSEGV, &action, &previous_segv);
    sigaction(SIGBUS, &action, &previous_bus);
#endif
    protect_all_clean();
}

static void
setup_regions(void)
{
    void *dvi;
    size_t dvi_len;

#if defined(_WIN32)
    find_engine_sections();
#endif
    add_region(DATA_START, (size_t) (DATA_STOP - DATA_START));
    add_region(BSS_START, (size_t) (BSS_STOP - BSS_START));

    ARRAY(mem, MEM_TOP);
    ARRAY(eqtb, eqtb_top);
    ARRAY(hash + HASH_OFFSET, 1 + hash_top - HASH_OFFSET);
    ARRAY(str_start, max_strings);
    ARRAY(str_pool, pool_size);
    ARRAY(font_info, font_mem_size);

    ARRAY(font_mapping, font_max);
    ARRAY(font_layout_engine, font_max);
    ARRAY(font_flags, font_max);
    ARRAY(font_letter_space, font_max);
    ARRAY(font_check, font_max);
    ARRAY(font_size, font_max);
    ARRAY(font_dsize, font_max);
    ARRAY(font_params, font_max);
    ARRAY(font_name, font_max);
    ARRAY(font_area, font_max);
    ARRAY(font_bc, font_max);
    ARRAY(font_ec, font_max);
    ARRAY(font_glue, font_max);
    ARRAY(hyphen_char, font_max);
    ARRAY(skew_char, font_max);
    ARRAY(bchar_label, font_max);
    ARRAY(font_bchar, font_max);
    ARRAY(font_false_bchar, font_max);
    ARRAY(char_base, font_max);
    ARRAY(width_base, font_max);
    ARRAY(height_base, font_max);
    ARRAY(depth_base, font_max);
    ARRAY(italic_base, font_max);
    ARRAY(lig_kern_base, font_max);
    ARRAY(kern_base, font_max);
    ARRAY(exten_base, font_max);
    ARRAY(param_base, font_max);
    ARRAY(font_used, font_max);

    ARRAY(buffer, buf_size);
    ARRAY(nest, nest_size);
    ARRAY(save_stack, save_size);
    ARRAY(input_stack, stack_size);
    ARRAY(input_file, max_in_open);
    ARRAY(line_stack, max_in_open);
    ARRAY(eof_seen, max_in_open);
    ARRAY(grp_stack, max_in_open);
    ARRAY(if_stack, max_in_open);
    ARRAY(source_filename_stack, max_in_open);
    ARRAY(full_source_filename_stack, max_in_open);
    ARRAY(param_stack, param_size);
    ARRAY(hyph_word, hyph_size);
    ARRAY(hyph_list, hyph_size);
    ARRAY(hyph_link, hyph_size);

    txp_shipout_region(&dvi, &dvi_len);
    add_region(dvi, dvi_len);
}

static double
now_ms(void)
{
#if defined(_WIN32)
    LARGE_INTEGER now, frequency;
    QueryPerformanceCounter(&now);
    QueryPerformanceFrequency(&frequency);
    return (double) now.QuadPart * 1000.0 / (double) frequency.QuadPart;
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
#endif
}

static void
remember_file(snapshot_t *s, UFILE *f)
{
    if (f == NULL || f->handle == INVALID_HANDLE || s->nfiles >= MAX_FILES)
        return;
    open_file_t *o = &s->files[s->nfiles++];
    o->file = f;
    o->record = *f;
    o->position = ttstub_input_seek(f->handle, 0, SEEK_CUR);
}

static chunk_t *
copy_unit(size_t u)
{
    chunk_t *c = xmalloc(sizeof(chunk_t) + units[u].len);
    c->refs = 1;
    c->len = units[u].len;
    memcpy(c->data, units[u].ptr, units[u].len);
    txp_stat_snapshot_bytes += sizeof(chunk_t) + units[u].len;
    return c;
}

static void
set_chunk(snapshot_t *s, size_t u, chunk_t *c)
{
    chunk_t *old = s->chunks[u];
    if (old && --old->refs == 0) {
        txp_stat_snapshot_bytes -= sizeof(chunk_t) + old->len;
        free(old);
    }
    s->chunks[u] = c;
}

static void
take_snapshot(void)
{
    snapshot_t *prev = nsnapshots > 0 ? snapshots[nsnapshots - 1] : NULL;
    snapshot_t *s = xcalloc(1, sizeof(snapshot_t));

    if (nsnapshots >= MAX_SNAPSHOTS)
        _tt_abort("txp: too many snapshots");

    s->chunks = xcalloc(nunits, sizeof(chunk_t *));
    if (prev) {
        memcpy(s->chunks, prev->chunks, nunits * sizeof(chunk_t *));
        for (size_t u = 0; u < nunits; u++)
            if (s->chunks[u])
                s->chunks[u]->refs++;
    }

    /* Units in pages written since the last checkpoint, plus unprotected units. */
    for (size_t k = 0; k < ndirty; k++) {
        size_t i = dirty_list[k];
        for (size_t u = unit_first[i]; u < nunits && units[u].page == (int) i; u++)
            set_chunk(s, u, copy_unit(u));
    }
    for (size_t u = 0; u < nunits; u++) {
        if (units[u].page >= 0)
            continue;
        const unsigned char *was = s->chunks[u] ? s->chunks[u]->data : baseline[u];
        if (memcmp(units[u].ptr, was, units[u].len) != 0)
            set_chunk(s, u, copy_unit(u));
    }
    txp_stat_last_dirty_pages = ndirty;
    reprotect_dirty();

    for (int i = 1; i <= in_open && i <= max_in_open; i++)
        remember_file(s, input_file[i]);
    for (int i = 0; i < 16; i++)
        if (read_open[i] != 2 /* CLOSED */)
            remember_file(s, read_file[i]);

    snapshots[nsnapshots++] = s;
}

static void
drop_snapshot(snapshot_t *s)
{
    for (size_t u = 0; u < nunits; u++)
        set_chunk(s, u, NULL);
    free(s->chunks);
    free(s);
}

static void
restore_unit(size_t u, const snapshot_t *target)
{
    int i = units[u].page;
    if (!target->chunks[u] && i >= 0 && !page_captured[i])
        return; /* never written, so still equal to the baseline */
    const unsigned char *want = target->chunks[u] ? target->chunks[u]->data : baseline[u];
    if (memcmp(units[u].ptr, want, units[u].len) == 0)
        return;
    if (i >= 0 && !page_dirty[i]) {
        capture_baseline((size_t) i);
        page_dirty[i] = 1;
        dirty_list[ndirty++] = (size_t) i;
        make_writable(pages[i]);
    }
    memcpy(units[u].ptr, want, units[u].len);
}

static void
restore_snapshot(int index)
{
    double start = now_ms();
    snapshot_t *target, *latest;
    UTF16_code *keep_native_text = native_text;
    int32_t keep_native_text_size = native_text_size;

    if (index < 0 || index >= nsnapshots)
        _tt_abort("txp: no snapshot %d", index);
    target = snapshots[index];
    latest = snapshots[nsnapshots - 1];

    /* A unit can differ from the target only if a later snapshot recorded a new
     * copy of it, if its page was written since the last checkpoint, or if it is
     * unprotected. */
    size_t ndirty_before = ndirty;
    for (size_t k = 0; k < ndirty_before; k++) {
        size_t i = dirty_list[k];
        for (size_t u = unit_first[i]; u < nunits && units[u].page == (int) i; u++)
            restore_unit(u, target);
    }
    for (size_t u = 0; u < nunits; u++)
        if (units[u].page < 0 || latest->chunks[u] != target->chunks[u])
            restore_unit(u, target);

    /* Memory now equals the target snapshot, so nothing is dirty relative to it. */
    reprotect_dirty();
    while (nsnapshots - 1 > index)
        drop_snapshot(snapshots[--nsnapshots]);

    /* native_text is grown with realloc, which frees the old block; keep the
     * current, larger buffer rather than the pointer saved in the snapshot. */
    native_text = keep_native_text;
    native_text_size = keep_native_text_size;

    for (int i = 0; i < target->nfiles; i++) {
        open_file_t *o = &target->files[i];
        *o->file = o->record;
        ttstub_input_seek(o->file->handle, (ssize_t) o->position, SEEK_SET);
    }

    txp_stat_last_restore_ms = now_ms() - start;
}

void
txp_checkpoint(void)
{
    double start = now_ms();
    int target;

    if (nregions == 0) {
        setup_regions();
        build_units();
    }
    take_snapshot();
    txp_stat_last_checkpoint_ms = now_ms() - start;

    target = on_checkpoint ? on_checkpoint(nsnapshots - 1, total_pages) : -1;
    if (target >= 0)
        restore_snapshot(target);
}

int
txp_wait_at_end(void)
{
    int target = on_end ? on_end(total_pages) : -1;

    if (target < 0)
        return 0;
    restore_snapshot(target);
    txp_resuming = true;
    return 1;
}
