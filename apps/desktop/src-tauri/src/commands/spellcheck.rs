use serde::Serialize;

const MAX_SPELLCHECK_TEXT_BYTES: usize = 64 * 1024;
const MAX_MISSPELLINGS_PER_REQUEST: usize = 100;
const MAX_SUGGESTIONS_PER_WORD: usize = 5;
const MAX_WORD_CHARS: usize = 128;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SpellcheckMisspelling {
    /// UTF-16 code unit start offset in the input string.
    pub start: usize,
    /// UTF-16 code unit end offset (exclusive) in the input string.
    pub end: usize,
    pub suggestions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SpellcheckResponse {
    pub supported: bool,
    pub misspellings: Vec<SpellcheckMisspelling>,
}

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
mod platform {
    use super::{
        SpellcheckMisspelling, SpellcheckResponse, MAX_MISSPELLINGS_PER_REQUEST,
        MAX_SUGGESTIONS_PER_WORD,
    };
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::NSSpellChecker;
    use objc2_foundation::{NSInteger, NSNotFound, NSString};
    use std::sync::{Mutex, OnceLock};

    static SPELLCHECK_LOCK: Mutex<()> = Mutex::new(());
    static SESSION_TAG: OnceLock<NSInteger> = OnceLock::new();

    fn session_tag() -> NSInteger {
        *SESSION_TAG.get_or_init(NSSpellChecker::uniqueSpellDocumentTag)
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

                let suggestions = checker
                    .guessesForWordRange_inString_language_inSpellDocumentWithTag(
                        range,
                        &ns_text,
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
                    .unwrap_or_default();

                misspellings.push(SpellcheckMisspelling {
                    start: range.location,
                    end,
                    suggestions,
                });
                offset = end;
            }

            SpellcheckResponse {
                supported: true,
                misspellings,
            }
        })
    }

    pub(super) fn check_text(text: &str, language: Option<&str>) -> SpellcheckResponse {
        check_text_with_tag(text, language, session_tag())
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

    pub(super) fn ignore_word(word: &str) {
        ignore_word_with_tag(word, session_tag());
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

    pub(super) fn check_text(_text: &str, _language: Option<&str>) -> SpellcheckResponse {
        SpellcheckResponse {
            supported: false,
            misspellings: Vec::new(),
        }
    }

    pub(super) fn learn_word(_word: &str) {}

    pub(super) fn ignore_word(_word: &str) {}
}

#[tauri::command]
pub async fn spellcheck_text(
    text: String,
    language: Option<String>,
) -> Result<SpellcheckResponse, String> {
    tokio::task::spawn_blocking(move || {
        let bounded = truncate_utf8_bytes(&text, MAX_SPELLCHECK_TEXT_BYTES);
        let lang = normalize_language(language.as_deref());
        platform::check_text(bounded, lang)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn spellcheck_learn_word(word: String) -> Result<(), String> {
    let word = sanitize_word(&word)?;
    tokio::task::spawn_blocking(move || {
        platform::learn_word(&word);
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn spellcheck_ignore_word(word: String) -> Result<(), String> {
    let word = sanitize_word(&word)?;
    tokio::task::spawn_blocking(move || {
        platform::ignore_word(&word);
    })
    .await
    .map_err(|e| e.to_string())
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
    fn macos_spellchecker_detects_misspellings_utf16_offsets_and_ignores() {
        let tag = platform::new_tag();
        let response = platform::check_text_with_tag("🚀 The quik brown fox.", Some("en_US"), tag);
        assert!(response.supported);
        // "🚀" is 2 UTF-16 units, " The " is 5 -> "quik" starts at UTF-16 index 7, ends at 11.
        let hit = response
            .misspellings
            .iter()
            .find(|item| item.start == 7 && item.end == 11)
            .expect("expected 'quik' misspelling at UTF-16 range 7..11");
        assert!(!hit.suggestions.is_empty());

        platform::ignore_word_with_tag("quik", tag);
        let after_ignore =
            platform::check_text_with_tag("🚀 The quik brown fox.", Some("en_US"), tag);
        assert!(after_ignore
            .misspellings
            .iter()
            .all(|item| !(item.start == 7 && item.end == 11)));

        platform::close_tag(tag);
    }
}
