use serde::Serialize;
use tauri::AppHandle;

#[cfg(any(target_os = "macos", test))]
const MAX_SPELLCHECK_TEXT_BYTES: usize = 64 * 1024;
#[cfg(target_os = "macos")]
const MAX_MISSPELLINGS_PER_REQUEST: usize = 100;
#[cfg(target_os = "macos")]
const MAX_SUGGESTIONS_PER_WORD: usize = 5;
const MAX_WORD_CHARS: usize = 128;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SpellcheckMisspelling {
    /// UTF-16 code unit start offset in the input string.
    pub start: usize,
    /// UTF-16 code unit end offset (exclusive) in the input string.
    pub end: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SpellcheckResponse {
    pub supported: bool,
    pub misspellings: Vec<SpellcheckMisspelling>,
}

#[cfg(any(target_os = "macos", test))]
fn normalize_language(language: Option<&str>) -> Option<&str> {
    language
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("auto"))
}

fn sanitize_word(word: &str) -> Result<String, String> {
    let trimmed = word.trim();
    if trimmed.is_empty() {
        return Err("Word must not be empty".into());
    }
    if trimmed.chars().count() > MAX_WORD_CHARS {
        return Err("Word is too long".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Word contains invalid characters".into());
    }
    Ok(trimmed.to_owned())
}

#[cfg(any(target_os = "macos", test))]
fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[cfg(target_os = "macos")]
async fn run_on_main<T, F>(app: &AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| e.to_string())?;
    rx.await
        .map_err(|_| "Spellcheck main-thread task was cancelled".to_string())
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{
        SpellcheckMisspelling, SpellcheckResponse, MAX_MISSPELLINGS_PER_REQUEST,
        MAX_SUGGESTIONS_PER_WORD,
    };
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::NSSpellChecker;
    use objc2_foundation::{NSInteger, NSNotFound, NSRange, NSString};
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    const MAX_DOCUMENT_TAGS: usize = 256;

    struct DocumentTagEntry {
        tag: NSInteger,
        last_used: u64,
    }

    struct DocumentTagStore {
        counter: u64,
        entries: HashMap<String, DocumentTagEntry>,
    }

    impl DocumentTagStore {
        fn new() -> Self {
            Self {
                counter: 0,
                entries: HashMap::new(),
            }
        }
    }

    static SPELLCHECK_LOCK: Mutex<()> = Mutex::new(());
    static SESSION_TAG: OnceLock<NSInteger> = OnceLock::new();
    static DOCUMENT_TAGS: OnceLock<Mutex<DocumentTagStore>> = OnceLock::new();

    fn session_tag() -> NSInteger {
        *SESSION_TAG.get_or_init(|| autoreleasepool(|_| NSSpellChecker::uniqueSpellDocumentTag()))
    }

    /// Returns the per-session NSSpellChecker document tag for `document_id`,
    /// allocating one on first access (must be called on the main thread outside tests).
    pub(super) fn tag_for_document(document_id: Option<&str>) -> NSInteger {
        let Some(key) = document_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return session_tag();
        };

        let store_lock = DOCUMENT_TAGS.get_or_init(|| Mutex::new(DocumentTagStore::new()));
        let mut store = store_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        store.counter = store.counter.saturating_add(1);
        let stamp = store.counter;

        if let Some(entry) = store.entries.get_mut(key) {
            entry.last_used = stamp;
            return entry.tag;
        }

        if store.entries.len() >= MAX_DOCUMENT_TAGS {
            if let Some(oldest_key) = store
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            {
                if let Some(removed) = store.entries.remove(&oldest_key) {
                    autoreleasepool(|_| {
                        NSSpellChecker::sharedSpellChecker().closeSpellDocumentWithTag(removed.tag);
                    });
                }
            }
        }

        let tag = autoreleasepool(|_| NSSpellChecker::uniqueSpellDocumentTag());
        store.entries.insert(
            key.to_owned(),
            DocumentTagEntry {
                tag,
                last_used: stamp,
            },
        );
        tag
    }

    pub(super) fn check_text_with_tag(
        text: &str,
        language: Option<&str>,
        tag: NSInteger,
    ) -> SpellcheckResponse {
        if text.is_empty() {
            return SpellcheckResponse {
                supported: true,
                misspellings: Vec::new(),
            };
        }

        let _guard = SPELLCHECK_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        autoreleasepool(|_| {
            let checker = NSSpellChecker::sharedSpellChecker();
            let ns_text = NSString::from_str(text);
            let ns_lang = language.map(NSString::from_str);
            let total_len = ns_text.length();
            let not_found = NSNotFound as usize;

            let mut offset: usize = 0;
            let mut misspellings = Vec::new();

            while offset < total_len && misspellings.len() < MAX_MISSPELLINGS_PER_REQUEST {
                let mut word_count: NSInteger = 0;
                // SAFETY: `word_count` is a valid aligned pointer to an `NSInteger` on the stack,
                // and `offset <= total_len <= isize::MAX` for any valid `NSString`.
                let range = unsafe {
                    checker.checkSpellingOfString_startingAt_language_wrap_inSpellDocumentWithTag_wordCount(
                        &ns_text,
                        offset as NSInteger,
                        ns_lang.as_deref(),
                        false,
                        tag,
                        &mut word_count,
                    )
                };

                if range.location == not_found
                    || range.length == 0
                    || range.location < offset
                    || range.location >= total_len
                {
                    break;
                }

                let end = range.location.saturating_add(range.length);
                if end > total_len {
                    break;
                }

                misspellings.push(SpellcheckMisspelling {
                    start: range.location,
                    end,
                });
                offset = end;
            }

            SpellcheckResponse {
                supported: true,
                misspellings,
            }
        })
    }

    pub(super) fn suggestions_for_word_with_tag(
        word: &str,
        language: Option<&str>,
        tag: NSInteger,
    ) -> Vec<String> {
        if word.is_empty() {
            return Vec::new();
        }

        let _guard = SPELLCHECK_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        autoreleasepool(|_| {
            let checker = NSSpellChecker::sharedSpellChecker();
            let ns_word = NSString::from_str(word);
            let ns_lang = language.map(NSString::from_str);
            let range = NSRange::new(0, ns_word.length());
            checker
                .guessesForWordRange_inString_language_inSpellDocumentWithTag(
                    range,
                    &ns_word,
                    ns_lang.as_deref(),
                    tag,
                )
                .map(|guesses| {
                    guesses
                        .iter()
                        .take(MAX_SUGGESTIONS_PER_WORD)
                        .map(|item| item.to_string())
                        .collect::<Vec<String>>()
                })
                .unwrap_or_default()
        })
    }

    pub(super) fn learn_word(word: &str) {
        let _guard = SPELLCHECK_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        autoreleasepool(|_| {
            let checker = NSSpellChecker::sharedSpellChecker();
            let ns_word = NSString::from_str(word);
            checker.learnWord(&ns_word);
        });
    }

    pub(super) fn ignore_word_with_tag(word: &str, tag: NSInteger) {
        let _guard = SPELLCHECK_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        autoreleasepool(|_| {
            let checker = NSSpellChecker::sharedSpellChecker();
            let ns_word = NSString::from_str(word);
            checker.ignoreWord_inSpellDocumentWithTag(&ns_word, tag);
        });
    }

    #[cfg(test)]
    pub(super) fn close_tag(tag: NSInteger) {
        let _guard = SPELLCHECK_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        autoreleasepool(|_| {
            NSSpellChecker::sharedSpellChecker().closeSpellDocumentWithTag(tag);
        });
    }

    #[cfg(test)]
    pub(super) fn new_tag() -> NSInteger {
        let _guard = SPELLCHECK_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        autoreleasepool(|_| NSSpellChecker::uniqueSpellDocumentTag())
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::SpellcheckResponse;

    pub(super) fn unsupported() -> SpellcheckResponse {
        SpellcheckResponse {
            supported: false,
            misspellings: Vec::new(),
        }
    }
}

#[tauri::command]
pub async fn spellcheck_text(
    app: AppHandle,
    text: String,
    language: Option<String>,
    document_id: Option<String>,
) -> Result<SpellcheckResponse, String> {
    #[cfg(target_os = "macos")]
    {
        let bounded = truncate_utf8_bytes(&text, MAX_SPELLCHECK_TEXT_BYTES).to_owned();
        if bounded.is_empty() {
            return Ok(SpellcheckResponse {
                supported: true,
                misspellings: Vec::new(),
            });
        }
        let lang = normalize_language(language.as_deref()).map(str::to_owned);
        run_on_main(&app, move || {
            let tag = platform::tag_for_document(document_id.as_deref());
            platform::check_text_with_tag(&bounded, lang.as_deref(), tag)
        })
        .await
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, text, language, document_id);
        Ok(platform::unsupported())
    }
}

#[tauri::command]
pub async fn spellcheck_suggestions(
    app: AppHandle,
    word: String,
    language: Option<String>,
    document_id: Option<String>,
) -> Result<Vec<String>, String> {
    let word = sanitize_word(&word)?;
    #[cfg(target_os = "macos")]
    {
        let lang = normalize_language(language.as_deref()).map(str::to_owned);
        run_on_main(&app, move || {
            let tag = platform::tag_for_document(document_id.as_deref());
            platform::suggestions_for_word_with_tag(&word, lang.as_deref(), tag)
        })
        .await
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, word, language, document_id);
        Ok(Vec::new())
    }
}

#[tauri::command]
pub async fn spellcheck_learn_word(app: AppHandle, word: String) -> Result<(), String> {
    let word = sanitize_word(&word)?;
    #[cfg(target_os = "macos")]
    {
        run_on_main(&app, move || {
            platform::learn_word(&word);
        })
        .await
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, word);
        Ok(())
    }
}

#[tauri::command]
pub async fn spellcheck_ignore_word(
    app: AppHandle,
    word: String,
    document_id: Option<String>,
) -> Result<(), String> {
    let word = sanitize_word(&word)?;
    #[cfg(target_os = "macos")]
    {
        run_on_main(&app, move || {
            let tag = platform::tag_for_document(document_id.as_deref());
            platform::ignore_word_with_tag(&word, tag);
        })
        .await
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, word, document_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_language_and_sanitizes_words() {
        assert_eq!(normalize_language(None), None);
        assert_eq!(normalize_language(Some("")), None);
        assert_eq!(normalize_language(Some("   ")), None);
        assert_eq!(normalize_language(Some("auto")), None);
        assert_eq!(normalize_language(Some("AUTO")), None);
        assert_eq!(normalize_language(Some(" en_US ")), Some("en_US"));

        assert_eq!(sanitize_word("  quik  ").unwrap(), "quik");
        assert!(sanitize_word("   ").is_err());
        assert!(sanitize_word("bad\nword").is_err());
        assert!(sanitize_word(&"a".repeat(MAX_WORD_CHARS + 1)).is_err());
    }

    #[test]
    fn truncates_text_at_utf8_char_boundary() {
        let sample = "hello 🚀 world";
        // "hello " is 6 bytes, "🚀" is 4 bytes (bytes 6..10)
        assert_eq!(truncate_utf8_bytes(sample, 8), "hello ");
        assert_eq!(truncate_utf8_bytes(sample, 10), "hello 🚀");
        assert_eq!(truncate_utf8_bytes(sample, 100), sample);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_spellchecker_detects_misspellings_utf16_offsets_and_per_document_ignores() {
        let tag_a = platform::new_tag();
        let tag_b = platform::new_tag();
        let response = platform::check_text_with_tag("🚀 The quik brown fox.", Some("en_US"), tag_a);
        assert!(response.supported);
        // "🚀" is 2 UTF-16 units, " The " is 5 -> "quik" starts at UTF-16 index 7, ends at 11.
        let hit = response
            .misspellings
            .iter()
            .find(|item| item.start == 7 && item.end == 11)
            .expect("expected 'quik' misspelling at UTF-16 range 7..11");
        assert_eq!(
            hit,
            &SpellcheckMisspelling {
                start: 7,
                end: 11
            }
        );

        let suggestions = platform::suggestions_for_word_with_tag("quik", Some("en_US"), tag_a);
        assert!(!suggestions.is_empty());
        assert!(suggestions.len() <= MAX_SUGGESTIONS_PER_WORD);
        assert!(suggestions.iter().any(|item| item == "quick"));

        platform::ignore_word_with_tag("quik", tag_a);
        let after_ignore_a =
            platform::check_text_with_tag("🚀 The quik brown fox.", Some("en_US"), tag_a);
        assert!(after_ignore_a
            .misspellings
            .iter()
            .all(|item| !(item.start == 7 && item.end == 11)));

        // Ignoring in document A must not ignore in document B.
        let doc_b = platform::check_text_with_tag("🚀 The quik brown fox.", Some("en_US"), tag_b);
        assert!(doc_b
            .misspellings
            .iter()
            .any(|item| item.start == 7 && item.end == 11));

        platform::close_tag(tag_a);
        platform::close_tag(tag_b);
    }
}
